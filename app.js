// Organism Sandbox - minimal but expandable engine
// High-level: Canvas editor with nodes (organs), edges (connectors),
// chemicals flowing along edges, simple per-tick processing with abilities.

(() => {
  // ---------- Types & constants ----------
  const TAU = Math.PI * 2;
  const GRID = 20;
  const organRadius = 22;

  // blendHexColors declared near color utils (hexToRgb/rgbToHex)
  const connectorWidth = 4;

  // Buff helpers (populated per tick in sim.buffs). Safe to call anytime.
  function organRateBuff(id){ try { return (sim?.buffs?.organRate?.get(id)) || 1; } catch(e){ return 1; } }
  function chemSpeedBuff(id){ try { return (sim?.buffs?.chemSpeed?.get(id)) || 1; } catch(e){ return 1; } }
  function groupSpeedBuff(id){ try { return (sim?.buffs?.groupSpeed?.get(id)) || 1; } catch(e){ return 1; } }
  function staminaRegenBuff(groupId){ try { return (sim?.buffs?.staminaRegen?.get(groupId)) || 1; } catch(e){ return 1; } }

  // Tools
  const Tools = Object.freeze({ SELECT: 'select', GRAB: 'grab', ERASE: 'erase', ORGAN: 'organ', CONNECT: 'connect', CHEM: 'chem', WALL: 'wall' });

  // Built-in organ archetypes (can be extended by users at runtime)
  const ORGAN_TYPES = [
    {
      id: 'repro',
      name: 'Sexual Reproductive System',
      color: '#ffd166',
      desc: 'Seed organ representing a sexual reproductive system; contains internal gamete production, fusion, and hormone signaling.',
      ability: (organ, ctx) => {
        // Periodic signaling pulses to bootstrap nearby flow
        const pulse = (organ.props?.pulse ?? 0.05);
        if (pulse > 0 && (state.tick % 30) === 0){
          ctx.emit(organ.id, { chemicalId: 'A', concentration: pulse });
        }
      },
    },
    {
      id: 'booster',
      name: 'Booster',
      color: '#6ea8fe',
      desc: 'Adds pressure to adjacent connectors, increasing flow speed.',
      ability: (organ, ctx) => {
  const amt0 = organ.props?.pressure ?? 0.6; // default 0.6
  const amt = amt0 * organRateBuff(organ.id);
  ctx.addPressure(organ.id, amt);
      },
    },
    {
      id: 'pump',
      name: 'Pump',
      color: '#6ea8fe',
      desc: 'Pumps the last injected chemical until its reservoir runs out; can auto-refill under conditions.',
      ability: (organ, ctx) => {
        const props = organ.props || {};
  let rate = clamp(props.rate ?? 0.05, 0, 1);
        const chemId = props.chemId;
        let fuel = Math.max(0, props.fuel ?? 0);
        const capacity = Math.max(0, props.capacity ?? 1.0);
        const autoRefill = props.autoRefill !== false; // default true
        const refillRate = clamp(props.refillRate ?? 0.05, 0, 1);
        const triggerTag = (props.triggerTag ?? 'signal') || null;
        const triggerBoost = Math.max(1, props.triggerBoost ?? 2.0);

  // Strength buff applies to rate
  rate *= organRateBuff(organ.id);

        // Optional: drain some incoming of same chem to refill (before emitting)
        if (autoRefill && chemId && fuel < capacity) {
          let need = Math.min(refillRate, capacity - fuel);
          for (const packet of ctx.incoming(organ.id)) {
            if (need <= 0) break;
            if (packet.chemical.id === chemId && packet.concentration > 0) {
              const take = Math.min(need, packet.concentration);
              packet.concentration -= take;
              fuel += take; need -= take;
            }
          }
        }

        // Condition: if a packet with triggerTag is present, boost rate this tick
        let rateEff = rate;
        if (triggerTag) {
          for (const packet of ctx.incoming(organ.id)) {
            if ((packet.chemical.tags||[]).includes(triggerTag)) { rateEff = rate * triggerBoost; break; }
          }
        }

        // Emit from reservoir
        if (chemId && rateEff > 0 && fuel > 0) {
          const emitAmt = Math.min(rateEff, fuel);
          ctx.emit(organ.id, { chemicalId: chemId, concentration: emitAmt });
          fuel -= emitAmt;
        }

        // Persist updated fuel
        organ.props = { ...props, fuel: clamp(fuel, 0, capacity) };
      },
    },
    {
      id: 'filter',
      name: 'Filter',
      color: '#36d399',
  desc: 'Attenuates chemicals by tag (e.g., reduces toxins, passes nutrients, passes signals).',
      // Attenuates specific chemicals
      ability: (organ, ctx) => {
  const att = (organ.props?.attenuation) || { toxin: 0.4, nutrient: 1.0, signal: 1.0, structural: 0.9 };
  const applyIn = organ.props?.applyIn ?? true;
        const allow = organ.props?.allowChemIds || [];
        const block = organ.props?.blockChemIds || [];
  if (!applyIn) return;
        const map = organ.props?.convertMap || {};
        for (const packet of ctx.incoming(organ.id)) {
          const id = packet.chemical.id;
          if (block.includes(id)) {
            packet.concentration = 0;
          } else {
            if (allow.length>0 && !allow.includes(id)) {
              packet.concentration *= 0.2;
            }
            if (packet.chemical.tags.includes('toxin')) packet.concentration *= clamp(att.toxin ?? 0.4, 0, 1);
            if (packet.chemical.tags.includes('nutrient')) packet.concentration *= clamp(att.nutrient ?? 1.0, 0, 1);
            if (packet.chemical.tags.includes('signal')) packet.concentration *= clamp(att.signal ?? 1.0, 0, 1);
            if (packet.chemical.tags.includes('structural')) packet.concentration *= clamp(att.structural ?? 0.9, 0, 1);
            // Per-chemical conversion map
            const to = map[id];
            if (to && to !== id) {
              const converted = packet.concentration; // convert all remaining
              packet.concentration = 0;
              ctx.emit(organ.id, { chemicalId: to, concentration: converted });
              // visual spark for conversion
              addEffect(organ.x, organ.y, `${id}→${to}`, (getChem(to)||{}).color);
            }
          }
        }
      },
    },
    {
      id: 'reactor',
      name: 'Reactor',
      color: '#a06bff',
      desc: 'Converts one chemical into another (A → B) at a set rate.',
      // Converts A -> B given recipe
      ability: (organ, ctx) => {
        const recipe = organ.props.recipe || { from: 'A', to: 'B', rate: 0.3 };
        for (const packet of ctx.incoming(organ.id)) {
          if (packet.chemical.id === recipe.from) {
            const converted = packet.concentration * (recipe.rate * organRateBuff(organ.id));
            packet.concentration -= converted;
            ctx.emit(organ.id, { chemicalId: recipe.to, concentration: converted });
          }
        }
      },
    },
    {
      id: 'crusher',
      name: 'Crusher',
      color: '#d97706',
      desc: 'Mechanically processes incoming packets; removes a small fraction as waste/heat without changing chemical identity.',
      ability: (organ, ctx) => {
        // Attenuation-only: process a fraction, and only the "loss" portion is removed
        const rate = clamp(organ.props?.rate ?? 0.5, 0, 1) * organRateBuff(organ.id);
        const loss = clamp(organ.props?.loss ?? 0.05, 0, 1);
        const targets = Array.isArray(organ.props?.targets) ? organ.props.targets.filter(Boolean) : [];
        if (rate <= 0) return;
        for (const packet of ctx.incoming(organ.id)){
          const id = packet.chemical?.id;
          if (targets.length && !targets.includes(id)) continue;
          const processed = packet.concentration * rate; // processed by crusher this tick
          if (processed <= 0) continue;
          const removed = processed * loss; // only a slice is lost as waste/heat
          packet.concentration -= removed;
          try { addEffect(organ.x, organ.y, 'crush', '#d97706'); } catch(e){}
        }
      },
    },
    {
      id: 'sink',
      name: 'Sink',
      color: '#ff6584',
      desc: 'Absorbs incoming chemicals to prevent buildup.',
      // Absorbs chemicals; useful to avoid build-up
      ability: (organ, ctx) => {
        const absorb = clamp((organ.props?.absorb ?? 0.9) * organRateBuff(organ.id), 0, 1); // percent absorbed
        const keep = 1 - absorb;
        for (const packet of ctx.incoming(organ.id)) {
          packet.concentration *= keep;
        }
      },
    },
    {
      id: 'excretor',
      name: 'Excretor',
      color: '#f59f00',
      desc: 'Excretes a fraction of incoming chemicals into the environment.',
      ability: (organ, ctx) => {
        const frac = clamp((organ.props?.excrete ?? 0.5) * organRateBuff(organ.id), 0, 1);
        for (const packet of ctx.incoming(organ.id)) packet.concentration *= (1 - frac);
      },
    },
    {
      id: 'special',
      name: 'Special',
      color: '#ff6ec7',
  desc: 'Activatable buff: speed, strength, growth, or stamina for chosen chemicals, organs, or systems.',
      ability: (organ, ctx) => {
        const p = organ.props || {};
  const mode = (p.mode || 'speed'); // 'speed' | 'strength' | 'growth' | 'stamina'
        const factor = Number.isFinite(p.factor) ? p.factor : 1.5;
        const tgt = p.targets || {};
        const groups = Array.isArray(tgt.groups) ? tgt.groups : [];
        const organs = Array.isArray(tgt.organs) ? tgt.organs : [];
        const chems = Array.isArray(tgt.chems) ? tgt.chems : [];
        const triggerTag = (p.triggerTag || '').trim();
        let activeTicks = Math.max(0, p.activeTicks || 0);
        const duration = Math.max(0, Math.floor(p.duration ?? 180));
        const manual = !!p.on;

        // Trigger via incoming tag
        if (triggerTag) {
          for (const pkt of ctx.incoming(organ.id)) {
            if ((pkt.chemical?.tags||[]).includes(triggerTag)) { activeTicks = duration; break; }
          }
        }
        const active = manual || activeTicks > 0;
        if (active && activeTicks > 0) activeTicks -= 1;
        // persist countdown
        organ.props = { ...(organ.props||{}), activeTicks };
        if (!active) return;

        // Apply effects
        if (mode === 'speed'){
          // Chemicals -> faster in connectors
          for (const cid of chems){ if (!cid) continue; const cur = sim.buffs.chemSpeed.get(cid) || 1; sim.buffs.chemSpeed.set(cid, cur * factor); }
          // Organs -> use their rates faster
          for (const oid of organs){ if (!oid) continue; const cur = sim.buffs.organRate.get(oid) || 1; sim.buffs.organRate.set(oid, cur * factor); }
          // Groups -> move faster
          for (const gid of groups){ if (!gid) continue; const cur = sim.buffs.groupSpeed.get(gid) || 1; sim.buffs.groupSpeed.set(gid, cur * factor); }
        } else if (mode === 'strength'){
          // Organs/Groups -> rate-based abilities scale up
          for (const oid of organs){ if (!oid) continue; const cur = sim.buffs.organRate.get(oid) || 1; sim.buffs.organRate.set(oid, cur * factor); }
          for (const gid of groups){ if (!gid) continue; for (const o of state.organs){ if (o.groupId === gid){ const cur = sim.buffs.organRate.get(o.id) || 1; sim.buffs.organRate.set(o.id, cur * factor); } } }
        } else if (mode === 'growth'){
          // Systems mature faster and can enlarge
          const ageBoost = Math.max(1, Math.floor(1 * factor));
          for (const gid of groups){ const g = state.groups[gid]; if (!g) continue; g.ageTicks = (g.ageTicks||0) + ageBoost; for (const o of state.organs){ if (o.groupId===gid){ o.size = clamp((o.size||1) + 0.001*factor, 0.5, 3); } } }
          for (const oid of organs){ const o = state.organs.find(x=>x.id===oid); if (o){ o.size = clamp((o.size||1) + 0.001*factor, 0.5, 3); if (o.groupId && state.groups[o.groupId]){ const g=state.groups[o.groupId]; g.ageTicks = (g.ageTicks||0) + ageBoost; } } }
        } else if (mode === 'stamina'){
          // Boost stamina regeneration for targeted groups
          for (const gid of groups){ if (!gid) continue; const cur = sim.buffs.staminaRegen.get(gid) || 1; sim.buffs.staminaRegen.set(gid, cur * factor); }
        }
      },
    },
    {
      id: 'isolator',
      name: 'Isolator',
      color: '#00c2a8',
      desc: 'Isolates certain tags internally; build sub-systems inside this organ.',
      ability: (organ, ctx) => {
        // Behavior primarily arises from its internal sub-system; noop at boundary for now.
      },
    },
    {
      id: 'custom',
      name: 'Custom',
      color: '#e58eff',
      desc: 'Rule-based organ. Configure color and rules in the inspector.',
      ability: (organ, ctx) => {
        const rules = Array.isArray(organ.props?.rules) ? organ.props.rules : [];
        // Helper: match a packet against a rule's chemId or tag
        const matches = (pkt, rule) => {
          if (rule.chemId && pkt.chemical?.id !== rule.chemId) return false;
          if (rule.tag && !(pkt.chemical?.tags||[]).includes(rule.tag)) return false;
          return true;
        };
        // Per-tick rules (not per-packet for emit/pressure; packet-based for others)
        for (const r of rules){
          if (!r || !r.type) continue;
          if (r.type === 'emit' && r.chemId && (r.amount||0) > 0){
            ctx.emit(organ.id, { chemicalId: r.chemId, concentration: r.amount });
            continue;
          }
          if (r.type === 'pressure' && (r.amount||0) !== 0){
            ctx.addPressure(organ.id, r.amount);
            continue;
          }
          if (r.type === 'scale'){
            const f = Number.isFinite(r.factor) ? r.factor : 1;
            const eff = f * organRateBuff(organ.id);
            for (const pkt of ctx.incoming(organ.id)){
              if (!matches(pkt, r)) continue;
              pkt.concentration *= eff;
            }
            continue;
          }
          if (r.type === 'absorb'){
            const rate = clamp(r.rate ?? 0.5, 0, 1) * organRateBuff(organ.id);
            const keep = clamp(1 - rate, 0, 1);
            for (const pkt of ctx.incoming(organ.id)){
              if (!matches(pkt, r)) continue;
              pkt.concentration *= keep;
            }
            continue;
          }
          if (r.type === 'convert' && r.toChemId){
            const rate = clamp(r.rate ?? 0.3, 0, 1) * organRateBuff(organ.id);
            for (const pkt of ctx.incoming(organ.id)){
              if (!matches(pkt, r)) continue;
              const take = pkt.concentration * rate;
              if (take > 0){
                pkt.concentration -= take;
                ctx.emit(organ.id, { chemicalId: r.toChemId, concentration: take });
              }
            }
            continue;
          }
        }
      },
    },
  ];

  function defaultPropsFor(type){
    switch(type){
  case 'repro': return { stage: 0, progress: 0, pulse: 0.05, subsystem: null };
  case 'booster': return { pressure: 0.6 };
  case 'pump': return { rate: 0.05, chemId: null, fuel: 0, capacity: 1.0, autoRefill: true, refillRate: 0.05, triggerTag: 'signal', triggerBoost: 2.0 };
  case 'filter': return { attenuation: { toxin: 0.4, nutrient: 1.0 }, allowChemIds: [], blockChemIds: [], applyIn: true, applyOut: true, convertMap: {} };
      case 'reactor': return { recipe: { from:'A', to:'B', rate:0.3 } };
  case 'crusher': return { rate: 0.5, loss: 0.05, targets: [] };
      case 'sink': return { absorb: 0.9 };
  case 'excretor': return { excrete: 0.5 };
  case 'special': return { mode: 'speed', factor: 1.5, on: false, triggerTag: '', duration: 180, activeTicks: 0, targets: { groups: [], organs: [], chems: [] } };
  case 'isolator': return { allowTag: 'nutrient', allowChemIds: [], systemName: '', subsystem: { organs: [], connectors: [] } };
  case 'custom': return { color: '#e58eff', rules: [] };
  case 'absorber': return { };
      default: return {};
    }
  }

  // Default chemicals (start empty; users or scenarios add their own)
  const DEFAULT_CHEMS = [];

  // ---------- State ----------
  const state = {
    tools: { current: Tools.SELECT },
    running: false,
    speed: 1,
    hoverId: null,
    selection: null, // { type: 'organ'|'conn', id }
    bodyName: 'Untitled Body',
    organs: [], // { id, type, x, y, props }
    connectors: [], // { id, a, b, flow, pressure }
    walls: [], // { id, a:{x,y}, b:{x,y}, type:'wall'|'charged', props:{} }
  chemicals: [...DEFAULT_CHEMS], // { id, name, color, tags[] }
    pendingConnect: { fromId: null },
    pendingWall: { from: null },
  tick: 0,
  bubble: { enabled: true, x: 400, y: 260, radius: 360, chemId: null, rate: 0.0, color: '#1a1f33', edge: '#446', edgeWidth: 2 },
  effects: [], // transient visuals like conversion sparks
  swarm: { enabled: false, particles: [] },
  movement: { enabled: true },
  groups: {}, // groupId -> { vx, vy, memberIds: string[] }
  organisms: {}, // organismId -> { name, color, speed, stamina, behavior, groupIds: string[], vx, vy, ageTicks, nutrientIn, gender, mateCooldown, autoReproduce }
  world: { mode: 'build', buildLocked: false, mutations: { enabled: true, rate: 1 }, aesthetics: null, spawnComplexity: 1 },
  mods: { enabled: [], library: [], workshop: { id: 'mod_' + Math.random().toString(36).slice(2,7), name: 'My Mod', author: '', version: '0.1.0', description: '', chemicals: [], organTypes: [], scenarios: [], aesthetics: [], connectors: [], walls: [], blocks: [] }, presets: { connectors: [], walls: [], blocks: [] } },
  };

  // Aesthetics defaults and accessor
  function defaultAesthetics(){
    return {
      backgroundGradient: true,
      vignette: true,
      gridOpacity: 1.0,
      connectorCurve: 0.2,
      connectorArrows: false,
      packetGlow: true,
      labelScale: 1.0,
      showLabels: true,
      swarmDensity: 1.0,
      cinematic: false,
    };
  }
  function getAesthetics(){
    if (!state.world) state.world = { mode:'build', buildLocked:false, mutations:{ enabled:true, rate:1 } };
    if (!state.world.aesthetics) state.world.aesthetics = defaultAesthetics();
    return state.world.aesthetics;
  }

  // ---------- DOM ----------
  const canvas = document.getElementById('canvas');
  const hud = document.getElementById('hud');
  const ctx = canvas.getContext('2d');
  const inspector = document.getElementById('inspector-content');
  const status = document.getElementById('status');

  // Toolbar
  const $ = (id) => document.getElementById(id);
  const btnSelect = $('btn-select');
  const btnOrgan = $('btn-add-organ');
  const btnErase = $('btn-erase');
  const btnGrab = $('btn-grab');
  const btnConn = $('btn-add-connector');
  const selConnType = $('connector-type');
  const btnChem = $('btn-add-chemical');
  const btnWall = $('btn-add-wall');
  const btnPlay = $('btn-play');
  const btnStep = $('btn-step');
  const btnExport = $('btn-export');
  const btnImport = $('btn-import');
  const inpImport = $('file-import');
  const btnUndo = $('btn-undo');
  const btnRedo = $('btn-redo');
  const btnSpawn = $('btn-spawn-organism');
  const btnSwarm = $('btn-swarm');
  const btnMovement = $('btn-movement');
  const speed = $('speed');
  const organList = $('organ-list');
  const chemicalList = $('chemical-list');
  const btnNewChemical = $('btn-new-chemical');
  const btnBack = $('btn-back');
  const breadcrumb = $('breadcrumb');
  const inputBodyName = document.getElementById('body-name');
  const btnFreeMode = document.getElementById('btn-free-mode');
  const titleScreen = document.getElementById('title-screen');
  // Simple UI state
  state.ui = { tutorial: null, theme: 'light' };
  // Remove duplicate add-chemical entry: hide the prompt-based button; use palette "+ New chemical" tile instead
  if (btnNewChemical) btnNewChemical.style.display = 'none';

  // Theming
  function themePalette(){
    const t = state.ui?.theme || 'light';
    if (t === 'light'){
      return {
        bg: '#ffffff',
        grid: 'rgba(0,0,0,0.06)',
        text: '#1d2230',
        textMuted: '#5b647b',
        connector: '#CAD5E6',
        bubbleEdge: '#c8d2e3',
        bubbleFill: '#00000000',
      };
    }
    if (t === 'organs'){
      // Warm, fleshy look inspired by internal organs
      return {
        bg: '#2a0e14', // deep maroon
        grid: 'rgba(255, 200, 200, 0.05)',
        text: '#ffe8e8',
        textMuted: '#e8b7b7',
        connector: '#6b3036', // muted red-brown lines
        bubbleEdge: '#a84d57',
        bubbleFill: '#5b1d2400',
      };
    }
    return {
      bg: '#0a0d18',
      grid: 'rgba(255,255,255,0.06)',
      text: '#ffffff',
      textMuted: '#9aa3c7',
      connector: '#2a2f4b',
      bubbleEdge: '#446',
      bubbleFill: '#1a1f3300',
    };
  }
  function injectThemeStyles(){
    const id = 'app-theme';
    let el = document.getElementById(id);
    if (!el){ el = document.createElement('style'); el.id = id; document.head.appendChild(el); }
    el.textContent = `
      body{ background:${themePalette().bg}; color:${themePalette().text}; font-family: Segoe UI, system-ui, sans-serif; }
      #hud{ color:${themePalette().textMuted}; }
      .card{ background: ${state.ui.theme==='light'?'#f6f8fc':'#12172b'}; border:1px solid ${state.ui.theme==='light'?'#e4e9f2':'#24314d'}; border-radius:8px; }
      .prop{ padding:.25rem 0; }
      .row{ display:flex; gap:.5rem; align-items:center; }
      .tool, button.tool, button{ background:${state.ui.theme==='light'?'#ffffff':'#0f1427'}; border:1px solid ${state.ui.theme==='light'?'#d8e0ef':'#26304b'}; color:${themePalette().text}; padding:.35rem .6rem; border-radius:6px; cursor:pointer; }
    .tool:hover{ border-color:${state.ui.theme==='light'?'#bfcbe0':'#33436d'}; }
    .hl{ outline: 2px solid #5b8cff; box-shadow: 0 0 0 4px rgba(91,140,255,0.25); border-radius:6px; }
      input, select{ background:${state.ui.theme==='light'?'#ffffff':'#0f1427'}; border:1px solid ${state.ui.theme==='light'?'#d8e0ef':'#26304b'}; color:${themePalette().text}; border-radius:6px; padding:.25rem .4rem; }
      .chip{ background:${state.ui.theme==='light'?'#ffffff':'#0f1427'}; border:1px solid ${state.ui.theme==='light'?'#d8e0ef':'#26304b'}; color:${themePalette().text}; padding:.2rem .4rem; border-radius:999px; display:inline-flex; align-items:center; gap:.25rem; }
      .badge{ border:1px solid currentColor; border-radius:999px; padding:.05rem .3rem; font-size:.85em; }
      #title-screen{ background:${state.ui.theme==='light'?'#ffffff':'#0e1326'}; color:${themePalette().text}; }
  .title-bar{ padding:.5rem .25rem; }
  .container{ max-width: 780px; margin: 0 auto; padding: 8px 12px; }
  .scenario-list{ display:block; }
  .item{ padding:.4rem .5rem; border:1px solid ${state.ui.theme==='light'?'#e4e9f2':'#24314d'}; border-radius:6px; margin:.25rem 0; cursor:pointer; }
  .item:hover{ background:${state.ui.theme==='light'?'#fff':'#0f1427'}; border-color:${state.ui.theme==='light'?'#d2daeb':'#2b395c'}; }
  .kv{ display:flex; align-items:center; justify-content:space-between; gap:.5rem; }
      .muted{ color:${themePalette().textMuted}; }
    `;
  }
  function applyTheme(theme){
    state.ui.theme = theme || 'light';
    document.body.dataset.theme = state.ui.theme;
    injectThemeStyles();
    try { localStorage.setItem('theme', state.ui.theme); } catch {}
  }
  // Initialize theme from storage
  try { const t = localStorage.getItem('theme'); if (t) state.ui.theme = t; } catch {}
  applyTheme(state.ui.theme);

  function setTool(tool) {
  // Enforce build lock: only SELECT, GRAB, and CHEM allowed when locked
  if (state.world?.buildLocked && tool !== Tools.SELECT && tool !== Tools.GRAB && tool !== Tools.CHEM){
      status.textContent = 'Build locked in this mode.';
      tool = Tools.SELECT;
    }
    state.tools.current = tool;
  notifyTutorial('toolChanged', { tool });
    document.querySelectorAll('.tool').forEach((b) => b.classList.remove('active'));
    if (tool === Tools.SELECT) btnSelect.classList.add('active');
    if (tool === Tools.GRAB && btnGrab) btnGrab.classList.add('active');
  if (tool === Tools.ERASE && btnErase) btnErase.classList.add('active');
    if (tool === Tools.ORGAN) btnOrgan.classList.add('active');
    if (tool === Tools.CONNECT) btnConn.classList.add('active');
    if (tool === Tools.CHEM) btnChem.classList.add('active');
  if (tool === Tools.WALL && btnWall) btnWall.classList.add('active');
    status.textContent = `Tool: ${tool}`;
  }

  btnSelect.onclick = () => setTool(Tools.SELECT);
  btnOrgan.onclick = () => setTool(Tools.ORGAN);
  if (btnGrab) btnGrab.onclick = () => setTool(Tools.GRAB);
  if (btnErase) btnErase.onclick = () => setTool(Tools.ERASE);
  btnConn.onclick = () => setTool(Tools.CONNECT);
  btnChem.onclick = () => setTool(Tools.CHEM);
  if (btnWall) btnWall.onclick = () => setTool(Tools.WALL);
  btnPlay.onclick = () => { state.running = !state.running; btnPlay.textContent = state.running ? 'Pause' : 'Play'; if (state.running) notifyTutorial('play', { running: true }); };
  btnStep.onclick = () => step();
  btnExport.onclick = () => exportJSON();
  btnImport.onclick = () => inpImport.click();
  inpImport.onchange = (e) => importJSONFile(e.target.files[0]);
  speed.oninput = () => state.speed = parseFloat(speed.value);
  if (btnBack) btnBack.onclick = () => leaveOrgan();
  if (inputBodyName){ inputBodyName.value = state.bodyName; inputBodyName.oninput = () => { state.bodyName = inputBodyName.value; updateBreadcrumb(); }; }
  if (btnUndo) btnUndo.onclick = () => undo();
  if (btnRedo) btnRedo.onclick = () => redo();
  if (btnSpawn) btnSpawn.onclick = () => { if (state.world.buildLocked) { status.textContent = 'Build locked in this mode.'; return; } spawnComplexOrganism(); };
  if (btnSwarm) btnSwarm.onclick = () => { state.swarm.enabled = !state.swarm.enabled; btnSwarm.textContent = `Swarm: ${state.swarm.enabled ? 'On' : 'Off'}`; };

  if (btnFreeMode) btnFreeMode.onclick = () => startEvolutionMode();
  const btnCustomMode = document.getElementById('btn-custom-mode');
  if (btnCustomMode) btnCustomMode.onclick = () => startCustomMode();
  // Optional: Tree Scenario button if present in HTML
  const btnTreeScenario = document.getElementById('btn-tree-scenario');
  if (btnTreeScenario) btnTreeScenario.onclick = () => startTreeScenario();
  // Build a scenario list on the title screen if present
  setupTitleScreenUI();

  function setupTitleScreenUI(){
    if (!titleScreen) return;
    // Ensure a centered container
    let container = document.getElementById('title-container');
    if (!container){ container = document.createElement('div'); container.id='title-container'; container.className='container'; titleScreen.appendChild(container); }
    // Header with theme toggle
    let header = document.getElementById('title-header');
    if (!header){
      header = document.createElement('div');
      header.id = 'title-header';
      header.className = 'title-bar';
      header.style.display = 'flex'; header.style.alignItems='center'; header.style.justifyContent='space-between'; header.style.gap='8px'; header.style.marginTop='8px';
      const h = document.createElement('div'); h.textContent = 'Organism Sandbox'; h.style.fontSize='20px'; h.style.fontWeight='600';
      const right = document.createElement('div'); right.style.display='flex'; right.style.gap='8px';
      const btnTheme = document.createElement('button'); btnTheme.id='btn-theme-toggle'; btnTheme.className='tool'; btnTheme.textContent = state.ui.theme==='light'?'Dark mode':'Light mode';
      btnTheme.onclick = ()=>{ applyTheme(state.ui.theme==='light'?'dark':'light'); const b=document.getElementById('btn-theme-toggle'); if (b) b.textContent = state.ui.theme==='light'?'Dark mode':'Light mode'; markDirty(); };
      right.appendChild(btnTheme);
      header.appendChild(h); header.appendChild(right);
      container.appendChild(header);
    } else {
      const b=document.getElementById('btn-theme-toggle'); if (b) b.textContent = state.ui.theme==='light'?'Dark mode':'Light mode';
      if (header.parentElement !== container) container.appendChild(header);
    }
    let list = document.getElementById('scenario-list');
    if (!list){
      list = document.createElement('div');
      list.id = 'scenario-list';
      list.className = 'scenario-list';
      list.style.marginTop = '12px';
      container.appendChild(list);
    }
    else if (list.parentElement !== container){ container.appendChild(list); }
  list.innerHTML = '';
    const mk = (label, handler, desc) => {
      const card = document.createElement('div'); card.className = 'card'; card.style.padding='10px'; card.style.margin='6px 4px';
      const row = document.createElement('div'); row.className='row'; row.style.justifyContent='space-between';
      const left = document.createElement('div');
      const title = document.createElement('div'); title.textContent = label; title.style.fontWeight='600';
      const sub = document.createElement('div'); sub.className='muted'; sub.textContent = desc || '';
      left.appendChild(title); if (desc) left.appendChild(sub);
      const run = document.createElement('button'); run.className='tool'; run.textContent='Start'; run.onclick=handler;
      row.appendChild(left); row.appendChild(run);
      card.appendChild(row);
      return card;
    };
    // ---- Categorized sections ----
    function sectionHeader(text){
      const h = document.createElement('div');
      h.textContent = text;
      h.style.margin = '20px 6px 4px';
      h.style.fontSize = '14px';
      h.style.letterSpacing = '0.5px';
      h.style.fontWeight = '600';
      h.style.textTransform = 'uppercase';
      h.style.opacity = '0.85';
      return h;
    }
    // Modes
    list.appendChild(sectionHeader('Modes'));
    list.appendChild(mk('Wild Mode', startWildMode, 'Petri dish of single-celled organisms. Click a cell to open its inner world.'));
    list.appendChild(mk('Evolution Mode', startEvolutionMode, 'Evolve organisms over time with mating enabled.'));
    list.appendChild(mk('Custom Mode', startCustomMode, 'Open sandbox: build organs, systems, and organisms from scratch.'));
    // Scenarios (built-in)
    list.appendChild(sectionHeader('Scenarios'));
    list.appendChild(mk('Tree Growth', startTreeScenario, 'Grow a tree vertically by managing nutrient intake.'));
    list.appendChild(mk('DNA Replication', startDNAScenario, 'Helicase unwinds; polymerases build leading/lagging strands with Okazaki fragments.'));
    list.appendChild(mk('Dunehopper Rodent', startDunehopperScenario, 'Explore a complex multi-system organism.'));
    // Mod-provided scenarios (if any)
    const extraScenarios = [];
    try {
      for (const libMod of state.mods.library){
        if (Array.isArray(libMod.scenarios)){
          for (const sc of libMod.scenarios){ extraScenarios.push(sc); }
        }
      }
      if (Array.isArray(state.mods.workshop?.scenarios)){
        for (const sc of state.mods.workshop.scenarios){ extraScenarios.push(sc); }
      }
    } catch {}
    if (extraScenarios.length){
      list.appendChild(sectionHeader('Custom Scenarios'));
      for (const sc of extraScenarios){
        const handler = () => { try { startScenarioFromMod(sc); } catch(e){ console.error(e); alert('Failed to start scenario'); } };
        list.appendChild(mk(sc.name||'Scenario', handler, sc.description||'Mod scenario'));
      }
    }
    // Learning / Utilities
    list.appendChild(sectionHeader('Extras'));
    list.appendChild(mk('Tutorial', startTutorial, 'Interactive tour of controls and concepts.'));

  // Mod Maker entry
  const modCard = document.createElement('div'); modCard.className='card'; modCard.style.padding='10px'; modCard.style.margin='6px 4px';
  const modRow = document.createElement('div'); modRow.className='row'; modRow.style.justifyContent='space-between';
  const modLeft = document.createElement('div');
  const modTitle = document.createElement('div'); modTitle.textContent = 'Workshop (Mod Maker)'; modTitle.style.fontWeight='600';
  const modSub = document.createElement('div'); modSub.className='muted'; modSub.textContent = 'Create new chemicals, organs, scenarios, and style presets.';
  modLeft.appendChild(modTitle); modLeft.appendChild(modSub);
  const modOpen = document.createElement('button'); modOpen.className='tool'; modOpen.textContent='Open Workshop'; modOpen.onclick = () => openWorkshop();
  modRow.appendChild(modLeft); modRow.appendChild(modOpen); modCard.appendChild(modRow); list.appendChild(modCard);
  }

  function goToTitleScreen(){
    state.running = false; if (btnPlay) btnPlay.textContent = 'Play';
    if (titleScreen) titleScreen.style.display = 'block';
    // Keep current graph; title overlays. Optionally clear selection.
    state.selection = null; updateInspector();
  }

  // Launch a scenario object coming from a mod (structure similar to built-ins)
  function startScenarioFromMod(sc){
    if (!sc) return;
    if (titleScreen) titleScreen.style.display='none';
    // Minimal expected fields: id, name, build(state)?, hooks?
    // Clear current graph if scenario wants a clean slate
    try {
      if (sc.reset !== false){
        state.organs = []; state.connectors = []; state.walls = []; state.groups = {}; state.organisms = {};
      }
      if (typeof sc.build === 'function') sc.build(state);
      state.scenario = { id: sc.id || ('mod_'+Math.random().toString(36).slice(2,7)), name: sc.name||'Scenario', hooks: sc.hooks||{} };
      state.world.mode = sc.worldMode || 'scenario-tree';
      setTool(Tools.SELECT); updateInspector(); markDirty();
    } catch(e){ console.error('startScenarioFromMod error', e); alert('Scenario failed to start'); }
  }

  // ---------- Mod Maker (Workshop) ----------
  function openWorkshop(){
    // Overlay panel with simple tabbed editor
    const overlay = document.createElement('div'); overlay.id='workshop'; overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background=(state.ui.theme==='light'?'rgba(255,255,255,0.98)':'rgba(10,12,20,0.98)'); overlay.style.zIndex='9999'; overlay.style.display='flex'; overlay.style.flexDirection='column';
    const bar = document.createElement('div'); bar.className='title-bar'; bar.style.display='flex'; bar.style.justifyContent='space-between'; bar.style.alignItems='center'; bar.style.padding='8px 12px';
    const left = document.createElement('div'); left.style.display='flex'; left.style.gap='8px';
    const title = document.createElement('div'); title.textContent = 'Workshop: Mod Maker'; title.style.fontWeight='600';
    const info = document.createElement('div'); info.className='muted'; info.textContent = 'Design mods with custom chemicals, organ types, scenarios, and look & feel.'; info.style.marginLeft='8px';
    left.appendChild(title); left.appendChild(info);
  const right = document.createElement('div'); right.style.display='flex'; right.style.gap='8px';
  const btnApply = document.createElement('button'); btnApply.className='tool'; btnApply.textContent='Apply to Sandbox'; btnApply.title='Registers chemicals, organs, blocks, etc.';
  btnApply.onclick = ()=>{ try{ applyMod(state.mods.workshop); renderPalettes(); status.textContent='Applied current mod to sandbox'; overlay.remove(); }catch(e){ console.error(e); alert('Could not apply mod'); } };
  const btnClose = document.createElement('button'); btnClose.className='tool'; btnClose.textContent='Close'; btnClose.onclick=()=>overlay.remove();
  right.appendChild(btnApply); right.appendChild(btnClose); bar.appendChild(left); bar.appendChild(right); overlay.appendChild(bar);
    const content = document.createElement('div'); content.style.display='grid'; content.style.gridTemplateColumns='240px 1fr'; content.style.flex='1'; content.style.gap='8px'; content.style.padding='8px 12px';
    const nav = document.createElement('div'); nav.style.display='flex'; nav.style.flexDirection='column'; nav.style.gap='6px';
    function mkNav(label, on){ const b=document.createElement('button'); b.className='tool'; b.textContent=label; b.onclick=on; return b; }
    const panel = document.createElement('div'); panel.className='card'; panel.style.padding='10px'; panel.style.overflow='auto';
    content.appendChild(nav); content.appendChild(panel); overlay.appendChild(content);
    document.body.appendChild(overlay);

    const W = state.mods.workshop;
    function editMeta(){
      panel.innerHTML = '';
      const meta = html(`<div>
        <div class="prop"><label>Name</label><input id="mm-name" value="${W.name}"></div>
        <div class="prop"><label>Author</label><input id="mm-author" value="${W.author}"></div>
        <div class="prop"><label>Version</label><input id="mm-version" value="${W.version}"></div>
        <div class="prop"><label>Description</label><input id="mm-desc" value="${W.description}"></div>
      </div>`);
      panel.appendChild(meta);
      meta.querySelector('#mm-name').oninput = (e)=>{ W.name=e.target.value; };
      meta.querySelector('#mm-author').oninput = (e)=>{ W.author=e.target.value; };
      meta.querySelector('#mm-version').oninput = (e)=>{ W.version=e.target.value; };
      meta.querySelector('#mm-desc').oninput = (e)=>{ W.description=e.target.value; };
      const actions = html(`<div class="row" style="margin-top:8px;gap:6px;"><button id="mm-export" class="tool">Export Mod</button><button id="mm-import" class="tool">Import Mod</button><input id="mm-file" type="file" accept="application/json" style="display:none"></div>`);
      panel.appendChild(actions);
      actions.querySelector('#mm-export').onclick = ()=> exportMod(W);
      actions.querySelector('#mm-import').onclick = ()=> actions.querySelector('#mm-file').click();
      actions.querySelector('#mm-file').onchange = (e)=> importModFile(e.target.files[0]);
    }
    function editChemicals(){
      panel.innerHTML='';
      const list = document.createElement('div'); panel.appendChild(list);
      // Periodic Table Creator
      const creatorCard = html(`<div class="card" style="padding:8px;margin:6px 0;">
        <div style="font-weight:600;margin-bottom:4px;">Chemical Creator (Periodic Table)</div>
        <div class="muted" style="margin-bottom:6px;">Click an element to add it as a chemical. ID = symbol, Name = element name, Color = themed. Tags default to 'nutrient'.</div>
        <div id="ptable" style="display:grid;grid-template-columns:repeat(18,20px);gap:3px;align-items:center;justify-content:flex-start;"></div>
          <div class="prop" style="margin-top:8px;"><label>Compound</label>
            <div class="row" style="gap:6px;">
              <input id="cc-formula" placeholder="e.g., H2O or C6H12O6" style="flex:1"> <button id="cc-add" class="tool">+ Add compound</button>
            </div>
            <div class="muted" id="cc-info"></div>
          </div>
      </div>`);
      panel.appendChild(creatorCard);
      const PT = [
        { sym:'H', name:'Hydrogen', col:'#9bdcfb', row:1, col:1 },
        { sym:'He', name:'Helium', col:'#f5b1ff', row:1, col:18 },
        { sym:'Li', name:'Lithium', col:'#ffb6b6', row:2, col:1 },
        { sym:'Be', name:'Beryllium', col:'#ffd6a5', row:2, col:2 },
        { sym:'B', name:'Boron', col:'#caffbf', row:2, col:13 },
        { sym:'C', name:'Carbon', col:'#a0aec0', row:2, col:14 },
        { sym:'N', name:'Nitrogen', col:'#93c5fd', row:2, col:15 },
        { sym:'O', name:'Oxygen', col:'#60a5fa', row:2, col:16 },
        { sym:'F', name:'Fluorine', col:'#fdba74', row:2, col:17 },
        { sym:'Ne', name:'Neon', col:'#fca5a5', row:2, col:18 },
        { sym:'Na', name:'Sodium', col:'#fcd34d', row:3, col:1 },
        { sym:'Mg', name:'Magnesium', col:'#fca5a5', row:3, col:2 },
        { sym:'Al', name:'Aluminium', col:'#c4b5fd', row:3, col:13 },
        { sym:'Si', name:'Silicon', col:'#a7f3d0', row:3, col:14 },
        { sym:'P', name:'Phosphorus', col:'#fbbf24', row:3, col:15 },
        { sym:'S', name:'Sulfur', col:'#fde047', row:3, col:16 },
        { sym:'Cl', name:'Chlorine', col:'#86efac', row:3, col:17 },
        { sym:'Ar', name:'Argon', col:'#fca5a5', row:3, col:18 },
        { sym:'K', name:'Potassium', col:'#f9a8d4', row:4, col:1 },
        { sym:'Ca', name:'Calcium', col:'#fcd34d', row:4, col:2 },
        { sym:'Fe', name:'Iron', col:'#94a3b8', row:4, col:8 },
        { sym:'Cu', name:'Copper', col:'#f59e0b', row:4, col:11 },
        { sym:'Zn', name:'Zinc', col:'#93c5fd', row:4, col:12 },
        { sym:'Br', name:'Bromine', col:'#f59e0b', row:4, col:17 },
        { sym:'Kr', name:'Krypton', col:'#fca5a5', row:4, col:18 },
        // A minimal, representative subset to keep UI compact; can be expanded later
      ];
      const ptable = creatorCard.querySelector('#ptable');
      // Fill with empty spacers
      for (let r=1;r<=7;r++){ for (let c=1;c<=18;c++){ const cell=document.createElement('div'); cell.style.width='20px'; cell.style.height='20px'; cell.style.opacity='0.25'; ptable.appendChild(cell); } }
      // Place elements
      PT.forEach((e)=>{
        const idx = (e.row-1)*18 + (e.col-1);
        const cell = ptable.children[idx];
        cell.style.opacity='1'; cell.style.border='1px solid #39425f'; cell.style.borderRadius='3px'; cell.style.display='flex'; cell.style.alignItems='center'; cell.style.justifyContent='center'; cell.style.cursor='pointer'; cell.title = `${e.name} (${e.sym})`;
        cell.textContent = e.sym; cell.style.fontSize='10px'; cell.style.color= themePalette().text; cell.style.background = (state.ui.theme==='light'?'#ffffff':'#0f1427');
        cell.onclick = ()=>{
          // Add to workshop list (idempotent within workshop):
          const exists = (state.mods.workshop.chemicals||[]).some(x=>x.id===e.sym);
          if (!exists) state.mods.workshop.chemicals.push({ id:e.sym, name:e.name, color:e.col, tags:['nutrient'] });
          render();
        };
      });
  // Compound helper UI
  const frm = creatorCard.querySelector('#cc-formula');
  const inf = creatorCard.querySelector('#cc-info');
  const addCmp = creatorCard.querySelector('#cc-add');
  function preview(){ const f=(frm.value||'').trim(); if (!f){ inf.textContent=''; return; } const comp=parseFormula(f); const mm=computeMolarMass(comp); inf.textContent = Object.keys(comp).length? `${Object.entries(comp).map(([k,v])=>`${k}${v>1?v:''}`).join(' ')}  •  ${mm.toFixed(3)} g/mol` : 'Invalid formula'; }
  frm.oninput = preview; addCmp.onclick = ()=>{ const f=(frm.value||'').trim(); if (!f) return; const comp=parseFormula(f); if (!Object.keys(comp).length){ alert('Invalid formula'); return; } const name=f; const color=randomColor(); (W.chemicals||W.chemicals===undefined ? (W.chemicals=W.chemicals||[]) : W.chemicals).push({ id: f.toUpperCase().replace(/[^A-Z0-9]+/g,'' ).slice(0,6)||'CMP', name, color, tags:['nutrient'], formula:f, composition:comp, molarMass: computeMolarMass(comp) }); render(); };
      function rowUI(item, idx){
        const r = html(`<div class="row" style="align-items:center;gap:6px;margin:4px 0;">
          <input class="id" placeholder="ID" value="${item.id||''}" style="width:70px">
          <input class="name" placeholder="Name" value="${item.name||''}">
          <input class="color" type="color" value="${/^#([0-9a-f]{6})$/i.test(item.color||'')?item.color:'#6ea8fe'}" style="width:42px;height:28px">
          <input class="tags" placeholder="tags (a,b,c)" value="${(item.tags||[]).join(',')}">
          <button class="secondary del">x</button>
        </div>`);
        r.querySelector('.id').onchange=(e)=>{ item.id=(e.target.value||'').trim(); };
        r.querySelector('.name').onchange=(e)=>{ item.name=e.target.value; };
        r.querySelector('.color').onchange=(e)=>{ item.color=e.target.value; };
        r.querySelector('.tags').onchange=(e)=>{ item.tags=(e.target.value||'').split(',').map(s=>s.trim()).filter(Boolean); };
        r.querySelector('.del').onclick=()=>{ W.chemicals.splice(idx,1); render(); };
        return r;
      }
      function render(){ list.innerHTML=''; W.chemicals.forEach((c,i)=> list.appendChild(rowUI(c,i))); }
  const add = document.createElement('button'); add.className='tool'; add.textContent='+ Add chemical'; add.onclick=()=>{ W.chemicals.push({ id:'X', name:'New Chem', color:'#88ccff', tags:[] }); render(); };
      panel.appendChild(add);
      render();
    }
    function editOrgans(){
      panel.innerHTML='';
      const list = document.createElement('div'); panel.appendChild(list);
      function rowUI(item, idx){
        const r = html(`<div class="card" style="padding:8px;margin:6px 0;">
          <div class="row" style="justify-content:space-between;">
            <div class="kv"><span>${item.name||'Custom Organ'}</span><span class="badge" style="border-color:${item.color||'#999'};color:${item.color||'#999'}">${item.id||'id'}</span></div>
            <button class="secondary del">Delete</button>
          </div>
          <div class="row" style="gap:6px;margin-top:6px;">
            <input class="id" placeholder="id" value="${item.id||''}" style="width:80px">
            <input class="name" placeholder="name" value="${item.name||''}">
            <input class="color" type="color" value="${/^#([0-9a-f]{6})$/i.test(item.color||'')?item.color:'#999999'}" style="width:42px;height:28px">
          </div>
          <div class="prop"><label>Description</label><input class="desc" value="${item.desc||''}"></div>
      <div class="prop"><label>Behavior DSL</label>
            <div class="row" style="align-items:center; gap:6px;">
              <button class="tool vedit">Open Visual Editor</button>
        <button class="tool dedit">Diagram Creator</button>
        <span class="muted">Build visually, we’ll generate DSL for you.</span>
            </div>
            <textarea class="dsl" rows="4" placeholder="emit A 0.05\nconvert A->B 0.4">${item.dsl||''}</textarea>
            <div class="muted">Simple rules: emit <chem> <amount>, pressure <amount>, scale <tag|id> <factor>, absorb <tag|id> <rate>, convert A->B <rate></div>
          </div>
        </div>`);
        r.querySelector('.id').onchange=(e)=>{ item.id=(e.target.value||'').trim(); };
        r.querySelector('.name').onchange=(e)=>{ item.name=e.target.value; };
        r.querySelector('.color').onchange=(e)=>{ item.color=e.target.value; };
        r.querySelector('.desc').onchange=(e)=>{ item.desc=e.target.value; };
        r.querySelector('.dsl').onchange=(e)=>{ item.dsl=e.target.value; };
        r.querySelector('.vedit').onclick=()=>{ openVisualEditor(item, ()=>{ r.querySelector('.dsl').value = item.dsl||''; }); };
  r.querySelector('.dedit').onclick=()=>{ openDiagramCreator(item, ()=>{ r.querySelector('.dsl').value = item.dsl||''; }); };
        r.querySelector('.del').onclick=()=>{ W.organTypes.splice(idx,1); render(); };
        return r;
      }
      function render(){ list.innerHTML=''; W.organTypes.forEach((o,i)=> list.appendChild(rowUI(o,i))); }
      const add = document.createElement('button'); add.className='tool'; add.textContent='+ Add organ type'; add.onclick=()=>{ W.organTypes.push({ id:'customA', name:'Custom Organ', color:'#e58eff', desc:'', dsl:'' }); render(); };
      panel.appendChild(add);
      render();
    }
    function blocksToDSL(blocks){
      const lines = [];
      for (const b of blocks||[]){
        if (b && b.enabled===false) continue; // skip disabled steps
        if (b.type==='emit'){ lines.push(`emit ${b.chem||'A'} ${Math.max(0, Number(b.amount||0)).toFixed(3)}`); }
        if (b.type==='convert'){ lines.push(`convert ${(b.from||'A')}->${(b.to||'B')} ${Math.max(0, Math.min(1, Number(b.rate||0))).toFixed(3)}`); }
        if (b.type==='pressure'){ lines.push(`pressure ${Math.max(0, Number(b.amount||0)).toFixed(2)}`); }
        if (b.type==='scale'){ lines.push(`scale ${(b.key||'nutrient')} ${Number(b.factor||1).toFixed(2)}`); }
        if (b.type==='absorb'){ lines.push(`absorb ${(b.key||'toxin')} ${Math.max(0, Math.min(1, Number(b.rate||0))).toFixed(2)}`); }
        if (b.type && b.type.startsWith('custom:')){
          const id = b.type.slice(7);
          const defs = (state.mods?.workshop?.blocks)||[];
          const altDefs = (state.mods?.presets?.blocks)||[];
          const def = defs.find(x=>x.id===id) || altDefs.find(x=>x.id===id);
          if (def && typeof def.template==='string' && def.template.trim()){
            // Replace {{param}} placeholders; fall back to literal fields on block instance
            const expanded = def.template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k)=>{
              const hasVal = Object.prototype.hasOwnProperty.call(b, k);
              const v = hasVal ? b[k] : undefined;
              if (v===undefined || v===null) return '';
              return String(v);
            });
            expanded.split(/\r?\n/).forEach(line=>{ const t=line.trim(); if (t) lines.push(t); });
          }
        }
      }
      return lines.join('\n');
    }
  // Diagram Creator (geometric shapes with direct connections) → generates DSL via per-shape behavior and advanced rules
    function openDiagramCreator(item, onSaved){
      const overlay = document.createElement('div'); overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background=(state.ui.theme==='light'?'rgba(255,255,255,0.98)':'rgba(10,12,20,0.98)'); overlay.style.zIndex='10000'; overlay.style.display='flex'; overlay.style.flexDirection='column';
      const bar = document.createElement('div'); bar.className='title-bar'; bar.style.display='flex'; bar.style.justifyContent='space-between'; bar.style.alignItems='center'; bar.style.padding='8px 12px';
      const title = document.createElement('div'); title.textContent = `Diagram Creator: ${item.name||item.id}`; title.style.fontWeight='600';
      const right = document.createElement('div'); right.style.display='flex'; right.style.gap='8px';
      const btnSave = document.createElement('button'); btnSave.className='tool'; btnSave.textContent='Save';
  const btnClose = document.createElement('button'); btnClose.className='tool'; btnClose.textContent='Close';
      right.appendChild(btnSave); right.appendChild(btnClose); bar.appendChild(title); bar.appendChild(right); overlay.appendChild(bar);
  const body = document.createElement('div'); body.style.display='grid'; body.style.gridTemplateColumns='220px 1fr 320px'; body.style.gap='8px'; body.style.padding='8px 12px'; body.style.flex='1 1 0%'; body.style.minHeight='0'; body.style.gridTemplateRows='1fr'; overlay.appendChild(body);
  // size the grid body to viewport minus title bar to ensure inner columns can scroll
  function layout(){ const h = window.innerHeight || document.documentElement.clientHeight; body.style.height = Math.max(0, h - (bar.offsetHeight||0)) + 'px'; }
  layout();
  window.addEventListener('resize', layout);
      // Left palette with mode switch (Shapes | Polygon)
      const palette = document.createElement('div'); palette.className='card'; palette.style.padding='10px'; body.appendChild(palette);
      const modeRow = document.createElement('div'); modeRow.className='row'; modeRow.style.justifyContent='space-between';
      const modeLbl = document.createElement('div'); modeLbl.textContent='Mode'; modeLbl.style.fontWeight='600';
      const modeSel = document.createElement('select'); ['shapes','polygon'].forEach(m=>{ const o=document.createElement('option'); o.value=m; o.textContent=m; modeSel.appendChild(o); });
      modeRow.appendChild(modeLbl); modeRow.appendChild(modeSel); palette.appendChild(modeRow);
  const paletteInner = document.createElement('div'); paletteInner.style.marginTop='8px'; palette.appendChild(paletteInner);
  // Helpers used by inspectors
  function sanitizeKey(s){ return String(s==null?'':s).trim().replace(/\s+/g,'_'); }
  // Helper: collect all known tags from chemicals
  function getAllTags(){ const s=new Set(); (state.chemicals||[]).forEach(c=>{ (c.tags||[]).forEach(t=>s.add(t)); }); return Array.from(s).sort(); }
  function makeTagSelect(currentValue, onPick){ const sel=document.createElement('select'); const tags=getAllTags(); const def=document.createElement('option'); def.value=''; def.textContent='(choose tag)'; sel.appendChild(def); tags.forEach(t=>{ const o=document.createElement('option'); o.value=t; o.textContent=t; if (t===currentValue) o.selected=true; sel.appendChild(o); }); sel.onchange=(e)=>{ if (typeof onPick==='function') onPick(e.target.value); }; return sel; }
  function makePartSelect(list, currentRefId, onPick){ const sel=document.createElement('select'); const def=document.createElement('option'); def.value=''; def.textContent='(choose part)'; sel.appendChild(def); list.forEach(p=>{ const o=document.createElement('option'); o.value=p.id; o.textContent=p.label||p.id; if (p.id===currentRefId) o.selected=true; sel.appendChild(o); }); sel.onchange=(e)=>{ if (typeof onPick==='function') onPick(e.target.value); }; return sel; }
      function renderPalette(){
        paletteInner.innerHTML='';
        if (diagramMode==='shapes'){
          const head = document.createElement('div'); head.style.fontWeight='600'; head.style.marginBottom='6px'; head.textContent='Shapes'; paletteInner.appendChild(head);
          const pCircle = document.createElement('button'); pCircle.className='tool'; pCircle.textContent='Circle'; pCircle.style.display='block'; pCircle.style.margin='4px 0';
          const pRect = document.createElement('button'); pRect.className='tool'; pRect.textContent='Rectangle'; pRect.style.display='block'; pRect.style.margin='4px 0';
          const pTriangle = document.createElement('button'); pTriangle.className='tool'; pTriangle.textContent='Triangle'; pTriangle.style.display='block'; pTriangle.style.margin='4px 0';
          const pHex = document.createElement('button'); pHex.className='tool'; pHex.textContent='Hexagon'; pHex.style.display='block'; pHex.style.margin='4px 0';
          const hint = document.createElement('div'); hint.className='muted'; hint.style.marginTop='6px'; hint.textContent='Click a shape to add. Drag to move. Shapes snap to connect.';
          paletteInner.appendChild(pCircle); paletteInner.appendChild(pRect); paletteInner.appendChild(pTriangle); paletteInner.appendChild(pHex); paletteInner.appendChild(hint);
          pCircle.onclick=()=>addNode('circle');
          pRect.onclick=()=>addNode('rect');
          pTriangle.onclick=()=>addNode('triangle');
          pHex.onclick=()=>addNode('hex');
        } else {
          const head = document.createElement('div'); head.style.fontWeight='600'; head.style.marginBottom='6px'; head.textContent='Polygon Tool'; paletteInner.appendChild(head);
          const controls = document.createElement('div'); controls.style.display='flex'; controls.style.flexDirection='column'; controls.style.gap='6px';
          const current = selectedPolyId ? polyById(selectedPolyId) : (polys[0]||null);
          if (!selectedPolyId && current) selectedPolyId = current.id;
          const row1 = document.createElement('div'); row1.className='row'; row1.style.gap='6px';
          const chkClosed = document.createElement('input'); chkClosed.type='checkbox'; chkClosed.checked = !!(current?.closed); chkClosed.onchange=()=>{ if (!current) return; current.closed=!!chkClosed.checked; render(); };
          const lblClosed = document.createElement('label'); lblClosed.className='muted'; lblClosed.textContent='Closed'; row1.appendChild(chkClosed); row1.appendChild(lblClosed);
          const chkCurved = document.createElement('input'); chkCurved.type='checkbox'; chkCurved.checked = !!(current?.curved); chkCurved.onchange=()=>{ if (!current) return; current.curved=!!chkCurved.checked; render(); };
          const lblCurved = document.createElement('label'); lblCurved.className='muted'; lblCurved.textContent='Curved'; row1.appendChild(chkCurved); row1.appendChild(lblCurved);
          controls.appendChild(row1);
          // New polygon button (centered placement)
          const btnNewPoly = document.createElement('button'); btnNewPoly.className='tool'; btnNewPoly.textContent='+ New polygon'; btnNewPoly.onclick=()=>{
            const id='poly'+(++polySeq);
            const rect = svg.getBoundingClientRect(); const cx = (rect.left+rect.right)/2 - rect.left; const cy=(rect.top+rect.bottom)/2 - rect.top;
            const w=100, h=60; const pts=[ {x:cx-w/2, y:cy-h/2}, {x:cx+w/2, y:cy-h/2}, {x:cx+w/2, y:cy+h/2}, {x:cx-w/2, y:cy+h/2} ];
            polys.push({ id, points:pts, closed:true, curved:true, fill:(state.ui.theme==='light'?'#ffffff':'#0f1427'), stroke:'#4b5b88', strokeWidth:2.5, label:`Part ${polys.length+1}`, color:'#4b5b88', behavior:'emit', params:{ chem:'A', amount:0.05 }, advancedRules:[] });
            selectedPolyId=id; selectedPointIndex=null; render(); renderInspector();
          };
          controls.appendChild(btnNewPoly);
          // Randomize generator (replaces current polys with a procedurally connected set)
          const btnRand = document.createElement('button'); btnRand.className='tool'; btnRand.textContent='Randomize'; btnRand.onclick=()=>{ randomizePolygons(); }; controls.appendChild(btnRand);
          const row2 = document.createElement('div'); row2.className='row'; row2.style.gap='6px';
          const btnClear = document.createElement('button'); btnClear.className='secondary'; btnClear.textContent='Clear points'; btnClear.onclick=()=>{ if (!current) return; current.points=[]; selectedPointIndex=null; render(); renderInspector(); };
          row2.appendChild(btnClear);
          controls.appendChild(row2);
          const hint = document.createElement('div'); hint.className='muted'; hint.textContent='Use “New polygon” to add parts. Click to add points; drag to move. Points auto-connect when they’re close. Shift+Click a point to delete.'; controls.appendChild(hint);
          paletteInner.appendChild(controls);
        }
      }
      // Center work area with SVG
  const work = document.createElement('div'); work.className='card'; work.style.padding='0'; work.style.overflow='hidden'; work.style.position='relative'; body.appendChild(work);
  const svgNS='http://www.w3.org/2000/svg'; const svg=document.createElementNS(svgNS,'svg'); svg.setAttribute('width','100%'); svg.setAttribute('height','100%'); svg.style.position='absolute'; svg.style.inset='0'; work.appendChild(svg);
  const defs=document.createElementNS(svgNS,'defs');
  // subtle drop shadow for organ look
  const filt=document.createElementNS(svgNS,'filter'); filt.setAttribute('id','ds'); const feOffset=document.createElementNS(svgNS,'feOffset'); feOffset.setAttribute('dx','0'); feOffset.setAttribute('dy','2'); feOffset.setAttribute('result','off'); const feBlur=document.createElementNS(svgNS,'feGaussianBlur'); feBlur.setAttribute('stdDeviation','2'); feBlur.setAttribute('in','off'); feBlur.setAttribute('result','blur'); const feBlend=document.createElementNS(svgNS,'feBlend'); feBlend.setAttribute('mode','normal'); feBlend.setAttribute('in','SourceGraphic'); feBlend.setAttribute('in2','blur'); filt.appendChild(feOffset); filt.appendChild(feBlur); filt.appendChild(feBlend); defs.appendChild(filt);
  svg.appendChild(defs);
      // Procedural polygon randomizer
      function randomizePolygons(){
        // Helper randomness
        function rand(min,max){ return min + Math.random()*(max-min); }
        function randInt(min,max){ return Math.floor(rand(min,max+1)); }
        const chemIds = (state.chemicals||[]).map(c=>c.id).filter(Boolean);
        function pickChem(){ if (chemIds.length) return chemIds[Math.floor(Math.random()*chemIds.length)]; return (Math.random()<0.5?'A':'B'); }
        const rect = svg.getBoundingClientRect();
        const cx = (rect.left+rect.right)/2 - rect.left; const cy=(rect.top+rect.bottom)/2 - rect.top;
        const count = randInt(3,7);
        polys = []; links = [];
        for (let i=0;i<count;i++){
          const ang = (Math.PI*2*i)/count + rand(-0.25,0.25);
          const dist = rand(90, 170);
          const pcx = cx + dist * Math.cos(ang);
          const pcy = cy + dist * Math.sin(ang);
          const pointCount = randInt(4,7); const baseR = rand(28,52);
          // Generate candidate non-self-intersecting polygon by sampling angles then sorting
          let attempts=0; let points=[];
          while (attempts<40){
            attempts++;
            const raw=[];
            for (let j=0;j<pointCount;j++){
              const a = (Math.PI*2*j)/pointCount + rand(-0.6,0.6); // broad jitter
              const r = baseR * (0.65 + Math.random()*0.5);
              raw.push({ a, r });
            }
            // Sort by angle to ensure simple polygon (star-shaped wrt center)
            raw.sort((a,b)=>a.a-b.a);
            points = raw.map(o=>({ x: pcx + o.r*Math.cos(o.a), y: pcy + o.r*Math.sin(o.a) }));
            // Quick duplicate collapse
            for (let k=points.length-1;k>0;k--){ if (Math.hypot(points[k].x-points[k-1].x, points[k].y-points[k-1].y)<4) { points.splice(k,1); } }
            if (points.length<3){ continue; }
            // Close shape check for self-intersection using existing helper
            const tmpPoly={ points, closed:true };
            if (!polySelfIntersects(tmpPoly)) break; // success
          }
          // Fallback: if still intersecting, attempt convex hull
          if (polySelfIntersects({ points, closed:true })){
            // Graham scan hull
            const ptsCopy = points.slice();
            // find pivot
            let pivot=ptsCopy[0]; ptsCopy.forEach(p=>{ if (p.y<pivot.y || (p.y===pivot.y && p.x<pivot.x)) pivot=p; });
            ptsCopy.sort((a,b)=>{ const angA=Math.atan2(a.y-pivot.y,a.x-pivot.x); const angB=Math.atan2(b.y-pivot.y,b.x-pivot.x); if (angA===angB){ const dA=Math.hypot(a.x-pivot.x,a.y-pivot.y); const dB=Math.hypot(b.x-pivot.x,b.y-pivot.y); return dA-dB; } return angA-angB; });
            const hull=[]; function cross(o,a,b){ return (a.x-o.x)*(b.y-o.y)-(a.y-o.y)*(b.x-o.x); }
            for (const p of ptsCopy){ while (hull.length>=2 && cross(hull[hull.length-2], hull[hull.length-1], p)<=0) hull.pop(); hull.push(p); }
            points = hull;
          }
          const id='poly'+(++polySeq);
          const behaviors=['emit','convert','absorb','pressure'];
          const behavior = behaviors[Math.floor(Math.random()*behaviors.length)];
            let params={};
          if (behavior==='emit') params={ chem: pickChem(), amount: Number(rand(0.01,0.15).toFixed(3)) };
          else if (behavior==='convert') params={ from: pickChem(), to: pickChem(), rate: Number(rand(0.2,0.6).toFixed(3)) };
          else if (behavior==='absorb') params={ key: pickChem(), rate: Number(rand(0.2,0.6).toFixed(3)) };
          else if (behavior==='pressure') params={ amount: Number(rand(0.3,0.9).toFixed(2)) };
          polys.push({ id, points, closed:true, curved:true, fill:(state.ui.theme==='light'?'#ffffff':'#0f1427'), stroke:'#4b5b88', strokeWidth:2.5, label:`Part ${polys.length+1}`, color:'#4b5b88', behavior, params, advancedRules:[] });
        }
        // Assign nicer unique labels
        const namePool=[ 'Alpha','Beta','Gamma','Delta','Epsilon','Zeta','Eta','Theta','Iota','Kappa','Lambda','Sigma','Omega','Nova','Flux','Core','Nexus','Proto','Lumen','Astra','Pulse' ];
        const used=new Set();
        polys.forEach((p,i)=>{ let name=namePool[i]||(`${namePool[i%namePool.length]}_${Math.floor(i/namePool.length)+1}`); while(used.has(name)) name = name + '_'; used.add(name); p.label=name; });
        // Random advanced rule generation
        const tags = (typeof getAllTags==='function') ? getAllTags() : [];
        function randomAction(){ const t=['emit','convert','absorb','pressure'][randInt(0,3)]; if (t==='emit') return { type:'emit', chem: pickChem(), amount: Number(rand(0.01,0.12).toFixed(3)) }; if (t==='convert'){ let a=pickChem(), b=pickChem(); if (b===a) b = (a==='A'?'B':'A'); return { type:'convert', from:a, to:b, rate:Number(rand(0.2,0.7).toFixed(3)) }; } if (t==='absorb') return { type:'absorb', key: (Math.random()<0.5 && tags.length)? ('tagCandidate'&& tags[randInt(0,tags.length-1)]) : pickChem(), rate:Number(rand(0.2,0.6).toFixed(3)) }; if (t==='pressure') return { type:'pressure', amount:Number(rand(0.3,0.9).toFixed(2)) }; return { type:'emit', chem: pickChem(), amount:0.05 }; }
        polys.forEach((poly, idx)=>{
          poly.advancedRules = [];
          const ruleCount = randInt(0,2); // up to 2 rules per part for readability
          for (let r=0;r<ruleCount;r++){
            const ruleTypes = ['whenChem','whenRandom','pulse','whenBetween'];
            if (tags.length) ruleTypes.push('whenTag');
            if (polys.length>1) ruleTypes.push('whenPart');
            const rt = ruleTypes[randInt(0, ruleTypes.length-1)];
            if (rt==='whenChem') poly.advancedRules.push({ type:'whenChem', chem: pickChem(), op: (Math.random()<0.5?'>':'<'), value:Number(rand(0.15,0.85).toFixed(2)), action: randomAction() });
            else if (rt==='whenTag'){ const tg = tags[randInt(0,tags.length-1)]||'nutrient'; poly.advancedRules.push({ type:'whenTag', tag: tg, op:(Math.random()<0.5?'>':'<'), value:Number(rand(0.15,0.85).toFixed(2)), action: randomAction() }); }
            else if (rt==='whenPart'){ const others = polys.filter(p=>p.id!==poly.id); if (others.length){ const ref = others[randInt(0,others.length-1)]; poly.advancedRules.push({ type:'whenPart', partId: ref.id, op: (Math.random()<0.5?'>':'<'), value:Number(rand(0.15,0.85).toFixed(2)), action: randomAction(), useActionStyle: Math.random()<0.4 }); } }
            else if (rt==='whenBetween'){ const isTag = (Math.random()<0.4 && tags.length>0); const key = isTag ? tags[randInt(0,tags.length-1)] : pickChem(); let a=rand(0.05,0.6), b=rand(0.4,0.95); if (a>b){ const t=a;a=b;b=t; } poly.advancedRules.push({ type:'whenBetween', key, isTag, min:Number(a.toFixed(2)), max:Number(b.toFixed(2)), action: randomAction() }); }
            else if (rt==='whenRandom'){ poly.advancedRules.push({ type:'whenRandom', op:'<', p:Number(rand(0.2,0.8).toFixed(2)), action: randomAction() }); }
            else if (rt==='pulse'){ poly.advancedRules.push({ type:'pulse', period: randInt(80,200), duty: randInt(20,80), offset: randInt(0,40), action: randomAction() }); }
          }
        });
        // Auto-connect: chain + a few extra chords
        function nearestPair(a,b){ let bestA=-1,bestB=-1,bestD=1e9; (a.points||[]).forEach((pa,ai)=>{ (b.points||[]).forEach((pb,bi)=>{ const d=Math.hypot(pa.x-pb.x, pa.y-pb.y); if (d<bestD){ bestD=d; bestA=ai; bestB=bi; } }); }); return {a:bestA,b:bestB}; }
        // Ensure polygons physically touch (chain + optionally close loop)
        function ensureTouch(){
          const target=4; // desired max gap
          function closestInfo(A,B){ let best=null; let bestD=1e9; (A.points||[]).forEach(pa=>{ (B.points||[]).forEach(pb=>{ const d=Math.hypot(pa.x-pb.x, pa.y-pb.y); if (d<bestD){ bestD=d; best={pa,pb}; } }); }); return {d:bestD, pa:best?.pa, pb:best?.pb}; }
          for (let i=1;i<polys.length;i++){
            const P=polys[i-1], Q=polys[i]; const info=closestInfo(P,Q); if (!info.pa||!info.pb) continue; if (info.d>target){ const vx=info.pb.x-info.pa.x, vy=info.pb.y-info.pa.y; const len=Math.hypot(vx,vy); if (len>0){ const need = info.d-target; // move Q toward P
                const tx = -vx/len * need; const ty = -vy/len * need; Q.points.forEach(pt=>{ pt.x += tx; pt.y += ty; }); }
            }
          }
          // Also try to close loop if more than 2 polys
          if (polys.length>2){ const P=polys[0], Q=polys[polys.length-1]; const info=closestInfo(P,Q); if (info.d>target){ const vx=info.pb.x-info.pa.x, vy=info.pb.y-info.pa.y; const len=Math.hypot(vx,vy); if (len>0){ const need=info.d-target; const tx = -vx/len * need * 0.5; const ty=-vy/len * need * 0.5; // split difference
                // Move the latter polygon only slightly to reduce distortion chain
                Q.points.forEach(pt=>{ pt.x += tx; pt.y += ty; }); }
          } }
        }
        ensureTouch();
        for (let i=0;i<polys.length;i++){
          const A=polys[i], B=polys[(i+1)%polys.length];
          const pair=nearestPair(A,B); if (pair.a>=0 && pair.b>=0){ links.push({ from:{ id:A.id, pt:pair.a }, to:{ id:B.id, pt:pair.b } }); }
        }
        // Extra random links (avoid duplicates)
        for (let k=0;k<polys.length;k++){
          if (Math.random()<0.35){ const A=polys[k]; const B=polys[(k+2)%polys.length]; if (A.id!==B.id){ const pair=nearestPair(A,B); if (pair.a>=0 && pair.b>=0 && !links.some(l=>l.from.id===A.id && l.to.id===B.id)){ links.push({ from:{ id:A.id, pt:pair.a }, to:{ id:B.id, pt:pair.b } }); } } }
        }
        selectedPolyId = polys[0]?.id||null; selectedPointIndex=null;
        render(); renderInspector();
      }
      // Right inspector
  const inspector = document.createElement('div'); inspector.className='card'; inspector.style.padding='10px'; inspector.style.height='100%'; inspector.style.minHeight='0'; inspector.style.overflowY='auto'; inspector.style.overflowX='hidden'; body.appendChild(inspector);
      const info = document.createElement('div'); info.className='muted'; info.textContent='Select a shape to edit. Behavior drives generated DSL.'; info.style.marginBottom='6px'; inspector.appendChild(info);
      // State
  let diagramMode = (item.diagram && item.diagram.mode) ? item.diagram.mode : 'polygon';
      modeSel.value = diagramMode;
      modeSel.onchange = ()=>{ diagramMode = modeSel.value; renderPalette(); render(); renderInspector(); };
      let nodes = Array.isArray(item.diagram?.nodes) ? JSON.parse(JSON.stringify(item.diagram.nodes)) : [];
      let links = Array.isArray(item.diagram?.links) ? JSON.parse(JSON.stringify(item.diagram.links)) : [];
      // Upgrade legacy nodes (kind as behavior)
      nodes.forEach(n=>{ if (!n.shape){ n.shape='rect'; } if (!n.w) n.w=120; if (!n.h) n.h=70; if (n.kind && !n.behavior && ['emit','convert','absorb','pressure'].includes(n.kind)){ n.behavior=n.kind; n.kind='shape'; } if (!n.kind) n.kind='shape'; if (!n.params) n.params={}; if (!n.color) n.color = '#4b5b88'; });
  // Upgrade legacy link schema (string ids) to anchor-aware
  links = links.map(l=>{ if (typeof l.from==='string') return { from:{ id:l.from, a:'E' }, to:{ id:l.to, a:'W' } }; return l; });
  let seq = nodes.reduce((m,n)=>{ const k=parseInt(String(n.id||'').replace(/^p|^n/,''),10); return isNaN(k)?m:Math.max(m,k); }, 0);
  let selectedId = null; let dragging = null;
  const anchors = ['N','E','S','W'];
  // Polygon state — multiple parts
  let polys = (item.diagram && Array.isArray(item.diagram.polys)) ? JSON.parse(JSON.stringify(item.diagram.polys)) : [];
  // Migrate legacy single poly if present
  if ((!polys || polys.length===0) && item.diagram && item.diagram.poly){ const legacy = JSON.parse(JSON.stringify(item.diagram.poly)); if (!legacy.id) legacy.id = 'poly1'; polys = [ legacy ]; }
  if (!polys || polys.length===0){ polys = [{ id: 'poly1', points: [], closed: true, curved: true, fill: (state.ui.theme==='light'?'#ffffff':'#0f1427'), stroke: '#4b5b88', strokeWidth: 2.5, label: 'Part 1', color:'#4b5b88', behavior:'emit', params:{ chem:'A', amount:0.05 }, advancedRules: [] }]; }
  let polySeq = polys.reduce((m,p)=>{ const k=parseInt(String(p.id||'').replace(/^poly/,''),10); return isNaN(k)?m:Math.max(m,k); }, 0);
  let selectedPolyId = polys[0]?.id || null;
  function polyById(id){ return polys.find(p=>p.id===id); }
  // Selected point within selected poly
  let selectedPointIndex = null; let draggingPoint = null; // { polyId, index }
  let dragPolyAll = null; // { polyId, startX,startY,orig: [{x,y}...] }
  // helpers for direct connection
  function rectOf(n){ return { x:n.x, y:n.y, w:n.w, h:n.h, cx:n.x+n.w/2, cy:n.y+n.h/2 }; }
  function chooseAnchor(from, to){ const a=rectOf(from), b=rectOf(to); const dx=b.cx - a.cx, dy=b.cy - a.cy; if (Math.abs(dx) > Math.abs(dy)) return { from: dx>0?'E':'W', to: dx>0?'W':'E' }; else return { from: dy>0?'S':'N', to: dy>0?'N':'S' }; }
  function linkExists(aId, bId){ return links.some(l=> l.from.id===aId && l.to.id===bId); }
  function linkExistsPoint(aId, aPt, bId, bPt){ return links.some(l=> l.from.id===aId && l.to.id===bId && l.from.pt===aPt && l.to.pt===bPt); }
  function edgeDistance(a, b){ const ra=rectOf(a), rb=rectOf(b); const dx=Math.max(0, Math.max(ra.x - (rb.x+rb.w), rb.x - (ra.x+ra.w))); const dy=Math.max(0, Math.max(ra.y - (rb.y+rb.h), rb.y - (ra.y+ra.h))); return Math.hypot(dx, dy); }
      function addNode(shape){ const id='p'+(++seq); const base = { id, kind:'shape', shape, x:60, y:60, w: shape==='circle'?80:120, h: shape==='circle'?80:70, label: shape[0].toUpperCase()+shape.slice(1), color:'#4b5b88', behavior:'emit', params:{ chem:'A', amount:0.05 } }; nodes.push(base); render(); renderInspector(); }
      function nodeById(id){ return nodes.find(n=>n.id===id); }
      function anchorPos(n){ const cx=n.x+n.w/2, cy=n.y+n.h/2; const r=Math.min(n.w,n.h)/2; return {
        N: [cx, n.shape==='circle'? cy-r : n.y],
        S: [cx, n.shape==='circle'? cy+r : n.y+n.h],
        W: [n.shape==='circle'? cx-r : n.x, cy],
        E: [n.shape==='circle'? cx+r : n.x+n.w, cy]
      }; }
      function pathForTriangle(n){ const x=n.x, y=n.y, w=n.w, h=n.h; const p1=[x+w/2,y], p2=[x+w,y+h], p3=[x,y+h]; return `${p1[0]},${p1[1]} ${p2[0]},${p2[1]} ${p3[0]},${p3[1]}`; }
      function pathForHex(n){ const x=n.x, y=n.y, w=n.w, h=n.h; const cx=x+w/2, cy=y+h/2; const rx=w/2, ry=h/2; const pts=[]; for (let i=0;i<6;i++){ const a=(Math.PI/3)*i + Math.PI/6; pts.push([cx+rx*Math.cos(a), cy+ry*Math.sin(a)]); } return pts.map(p=>p[0]+','+p[1]).join(' '); }
      // Polygon helpers
  function centroid(pts){ if (!pts.length) return {x:0,y:0}; let sx=0, sy=0; pts.forEach(p=>{ sx+=p.x; sy+=p.y; }); return { x:sx/pts.length, y: sy/pts.length } }
  function nearestPoint(poly, x,y){ let best=-1, bd=1e9; (poly.points||[]).forEach((p,i)=>{ const d=Math.hypot(p.x-x, p.y-y); if (d<bd){ bd=d; best=i; } }); return { index: best, dist: bd } }
  function polyBBox(poly){ const pts=poly.points||[]; if (!pts.length) return { x:0,y:0,w:0,h:0,cx:0,cy:0 }; let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity; pts.forEach(p=>{ if(p.x<minX)minX=p.x; if(p.y<minY)minY=p.y; if(p.x>maxX)maxX=p.x; if(p.y>maxY)maxY=p.y; }); const w=Math.max(0,maxX-minX), h=Math.max(0,maxY-minY); return { x:minX, y:minY, w, h, cx:minX+w/2, cy:minY+h/2 } }
  function polyAnchorPos(poly){ const bb=polyBBox(poly); return { N:[bb.cx, bb.y], S:[bb.cx, bb.y+bb.h], W:[bb.x, bb.cy], E:[bb.x+bb.w, bb.cy] }; }
  function chooseAnchorPoly(pa, pb){ const a=polyBBox(pa), b=polyBBox(pb); const dx=b.cx - a.cx, dy=b.cy - a.cy; if (Math.abs(dx) > Math.abs(dy)) return { from: dx>0?'E':'W', to: dx>0?'W':'E' }; else return { from: dy>0?'S':'N', to: dy>0?'N':'S' }; }
  // (Removed) auto-connect functions: polygon connectivity now implicit via geometric proximity.
  function segmentsIntersect(p1,p2,p3,p4){ function orient(a,b,c){ return (b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x); } function onSeg(a,b,c){ return Math.min(a.x,b.x)-1e-6<=c.x && c.x<=Math.max(a.x,b.x)+1e-6 && Math.min(a.y,b.y)-1e-6<=c.y && c.y<=Math.max(a.y,b.y)+1e-6; } const o1=orient(p1,p2,p3); const o2=orient(p1,p2,p4); const o3=orient(p3,p4,p1); const o4=orient(p3,p4,p2); if (o1===0&&onSeg(p1,p2,p3)) return true; if (o2===0&&onSeg(p1,p2,p4)) return true; if (o3===0&&onSeg(p3,p4,p1)) return true; if (o4===0&&onSeg(p3,p4,p2)) return true; return (o1>0)!==(o2>0) && (o3>0)!==(o4>0); }
  function polySelfIntersects(poly){ const pts=poly.points||[]; if (pts.length<4) return false; const segs=[]; for (let i=0;i<pts.length-(poly.closed?0:1);i++){ const a=pts[i]; const b=pts[(i+1)%pts.length]; segs.push([a,b]); } for (let i=0;i<segs.length;i++){ for (let j=i+1;j<segs.length;j++){ // skip adjacent
        if (Math.abs(i-j)<=1) continue; if (poly.closed && ((i===0&&j===segs.length-1))) continue; const [a1,a2]=segs[i]; const [b1,b2]=segs[j]; if (segmentsIntersect(a1,a2,b1,b2)) return true; }
    } return false; }
  function polyPairAdjacent(a,b){ if (!a.points?.length || !b.points?.length) return false; // quick bbox reject
    const A=polyBBox(a), B=polyBBox(b); if (A.x>A.x+A.w || B.x>B.x+B.w){} // no-op to avoid linter
    const sep = (A.x>A.x); // dummy
    const disjoint = (A.x>A.x); // dummy
    if (A.x+A.w < B.x-6 || B.x+B.w < A.x-6 || A.y+A.h < B.y-6 || B.y+B.h < A.y-6) return false; // padded bbox
    // point distance threshold
    let best=Infinity; a.points.forEach(pa=>{ b.points.forEach(pb=>{ const d=Math.hypot(pa.x-pb.x, pa.y-pb.y); if (d<best) best=d; }); }); if (best<=14) return true; // near
    // edge intersection => adjacent
    for (let i=0;i<a.points.length;i++){ const a1=a.points[i], a2=a.points[(i+1)%a.points.length]; for (let j=0;j<b.points.length;j++){ const b1=b.points[j], b2=b.points[(j+1)%b.points.length]; if (segmentsIntersect(a1,a2,b1,b2)) return true; } }
    return false; }
  function buildAdjacency(){ const adj=new Map(); polys.forEach(p=>adj.set(p.id,new Set())); for (let i=0;i<polys.length;i++){ for (let j=i+1;j<polys.length;j++){ if (polyPairAdjacent(polys[i],polys[j])){ adj.get(polys[i].id).add(polys[j].id); adj.get(polys[j].id).add(polys[i].id); } } } return adj; }
      function catmullRomToBezierPath(pts, closed){
        if (pts.length<2) return '';
        const p = pts.map(p=>({x:p.x,y:p.y}));
        const res = [];
        function point(i){ if (closed){ const n=p.length; return p[(i+n)%n]; } return p[Math.max(0, Math.min(p.length-1, i))]; }
        res.push(`M ${p[0].x},${p[0].y}`);
        for (let i=0; i<p.length-1 + (closed?1:0); i++){
          const p0 = point(i-1);
          const p1 = point(i);
          const p2 = point(i+1);
          const p3 = point(i+2);
          // Catmull-Rom to Bezier conversion (tension=1)
          const c1x = p1.x + (p2.x - p0.x) / 6;
          const c1y = p1.y + (p2.y - p0.y) / 6;
          const c2x = p2.x - (p3.x - p1.x) / 6;
          const c2y = p2.y - (p3.y - p1.y) / 6;
          res.push(`C ${c1x},${c1y} ${c2x},${c2y} ${p2.x},${p2.y}`);
        }
        if (closed) res.push('Z');
        return res.join(' ');
      }
      function polygonPath(poly){
        const pts = poly.points || [];
        if (pts.length<2) return '';
        if (poly.curved){ return catmullRomToBezierPath(pts, !!poly.closed); }
        // straight edges
        const parts = [`M ${pts[0].x},${pts[0].y}`];
        for (let i=1;i<pts.length;i++){ parts.push(`L ${pts[i].x},${pts[i].y}`); }
        if (poly.closed) parts.push('Z');
        return parts.join(' ');
      }
      function render(){
        // clear
        while (svg.lastChild) svg.removeChild(svg.lastChild);
        svg.appendChild(defs);
        if (diagramMode==='shapes'){
          // draw links first as thick tubes with rounded caps (no arrows)
          links.forEach((l,i)=>{
            const a=nodeById(l.from?.id), b=nodeById(l.to?.id); if (!a||!b) return; const ap=anchorPos(a)[l.from.a||'E']; const bp=anchorPos(b)[l.to.a||'W'];
            // cubic Bezier for an organic tube
            const path=document.createElementNS(svgNS,'path');
            const cdx=(bp[0]-ap[0])*0.35, cdy=(bp[1]-ap[1])*0.35;
            const c1x=ap[0] + (l.from.a==='E'? Math.abs(cdx): l.from.a==='W'? -Math.abs(cdx): 0);
            const c1y=ap[1] + (l.from.a==='S'? Math.abs(cdy): l.from.a==='N'? -Math.abs(cdy): 0);
            const c2x=bp[0] - (l.to.a==='W'? Math.abs(cdx): l.to.a==='E'? -Math.abs(cdx): 0);
            const c2y=bp[1] - (l.to.a==='N'? Math.abs(cdy): l.to.a==='S'? -Math.abs(cdy): 0);
            path.setAttribute('d', `M ${ap[0]},${ap[1]} C ${c1x},${c1y} ${c2x},${c2y} ${bp[0]},${bp[1]}`);
            path.setAttribute('fill','none'); path.setAttribute('stroke', '#6bb9f0'); path.setAttribute('stroke-opacity','0.75'); path.setAttribute('stroke-width','8'); path.setAttribute('stroke-linecap','round'); path.setAttribute('stroke-linejoin','round'); path.style.cursor='pointer';
            path.addEventListener('click', (e)=>{ if (e.shiftKey){ links.splice(i,1); render(); } });
            svg.appendChild(path);
          });
          // draw nodes
          nodes.forEach(n=>{
            const g=document.createElementNS(svgNS,'g'); g.setAttribute('transform', `translate(0,0)`);
            // main shape
            let shapeEl=null; const stroke = (selectedId===n.id)?'#ffcc66':'#4b5b88'; const fill = state.ui.theme==='light'?'#ffffff':'#0f1427';
            if (n.shape==='rect'){
              shapeEl=document.createElementNS(svgNS,'rect'); shapeEl.setAttribute('x', n.x); shapeEl.setAttribute('y', n.y); shapeEl.setAttribute('width', n.w); shapeEl.setAttribute('height', n.h); shapeEl.setAttribute('rx','8');
            } else if (n.shape==='circle'){
              shapeEl=document.createElementNS(svgNS,'ellipse'); shapeEl.setAttribute('cx', n.x+n.w/2); shapeEl.setAttribute('cy', n.y+n.h/2); shapeEl.setAttribute('rx', n.w/2); shapeEl.setAttribute('ry', n.h/2);
            } else if (n.shape==='triangle'){
              shapeEl=document.createElementNS(svgNS,'polygon'); shapeEl.setAttribute('points', pathForTriangle(n));
            } else if (n.shape==='hex'){
              shapeEl=document.createElementNS(svgNS,'polygon'); shapeEl.setAttribute('points', pathForHex(n));
            }
        shapeEl.setAttribute('fill', fill); shapeEl.setAttribute('stroke', stroke); shapeEl.setAttribute('stroke-width','2.5'); shapeEl.setAttribute('filter','url(#ds)'); shapeEl.style.cursor='move';
        shapeEl.addEventListener('mousedown', (e)=>{ dragging={ id:n.id, ox:e.clientX, oy:e.clientY, x:n.x, y:n.y }; });
            shapeEl.addEventListener('click', (e)=>{ e.stopPropagation(); selectedId=n.id; render(); renderInspector(); });
            g.appendChild(shapeEl);
            // label
            const label=document.createElementNS(svgNS,'text'); label.setAttribute('x', n.x + n.w/2); label.setAttribute('y', n.y + n.h/2 + 5); label.setAttribute('text-anchor','middle'); label.setAttribute('fill', n.color || '#4b5b88'); label.style.userSelect='none'; label.style.pointerEvents='none'; label.textContent = n.label || n.shape; g.appendChild(label);
            svg.appendChild(g);
          });
        } else {
          // Polygon mode rendering
          // Draw links between polygon vertices as straight segments
          // (Removed) explicit link rendering; adjacency is implicit via proximity.
          // Then draw each polygon
          polys.forEach((poly)=>{
            const pathEl = document.createElementNS(svgNS,'path');
            const d = polygonPath(poly);
            if (d){ pathEl.setAttribute('d', d); pathEl.setAttribute('fill', poly.fill || 'none'); pathEl.setAttribute('stroke', (selectedPolyId===poly.id)?'#ffcc66':(poly.stroke || '#4b5b88')); pathEl.setAttribute('stroke-width', String(poly.strokeWidth||2.5)); pathEl.setAttribute('filter','url(#ds)');
              pathEl.style.cursor='move';
              pathEl.addEventListener('mousedown', (e)=>{ e.stopPropagation(); const rect=svg.getBoundingClientRect(); selectedPolyId=poly.id; selectedPointIndex=null; dragPolyAll = { polyId: poly.id, startX: e.clientX-rect.left, startY: e.clientY-rect.top, orig: (poly.points||[]).map(p=>({x:p.x,y:p.y})) }; renderInspector(); });
              pathEl.addEventListener('click', (e)=>{ e.stopPropagation(); selectedPolyId=poly.id; selectedPointIndex=null; render(); renderInspector(); });
              svg.appendChild(pathEl); }
            // Points/handles visible for all polys; stronger style for selected poly/point
            (poly.points||[]).forEach((p,i)=>{
              const isSelPoly = (selectedPolyId===poly.id);
              const isSelPt = isSelPoly && (selectedPointIndex===i);
              const c = document.createElementNS(svgNS,'circle');
              c.setAttribute('cx', p.x); c.setAttribute('cy', p.y);
              c.setAttribute('r', String(isSelPt ? 6 : isSelPoly ? 5 : 3.5));
              c.setAttribute('fill', isSelPt ? '#ffcc66' : isSelPoly ? '#6bb9f0' : '#88c6ff');
              c.setAttribute('stroke', '#123'); c.setAttribute('stroke-width','1'); c.style.cursor='pointer';
              c.addEventListener('mousedown', (e)=>{ e.stopPropagation(); const rect=svg.getBoundingClientRect(); selectedPolyId=poly.id; draggingPoint = { polyId: poly.id, index: i }; selectedPointIndex=i; renderInspector(); });
              c.addEventListener('click', (e)=>{ e.stopPropagation(); selectedPolyId=poly.id; if (e.shiftKey){ poly.points.splice(i,1); selectedPointIndex=null; draggingPoint=null; render(); renderInspector(); } else { selectedPointIndex=i; renderInspector(); } });
              svg.appendChild(c);
            });
            // Label at centroid
            if ((poly.points||[]).length){ const C=centroid(poly.points); const label=document.createElementNS(svgNS,'text'); label.setAttribute('x', C.x); label.setAttribute('y', C.y); label.setAttribute('text-anchor','middle'); label.setAttribute('fill', poly.color || '#4b5b88'); label.style.userSelect='none'; label.style.pointerEvents='none'; label.textContent = poly.label || 'Part'; svg.appendChild(label); }
          });
        }
      }
    function renderInspector(){ inspector.innerHTML=''; inspector.appendChild(info.cloneNode(true));
        if (diagramMode==='polygon'){
          const wrap=document.createElement('div');
          const current = selectedPolyId ? polyById(selectedPolyId) : null;
          if (!current){ wrap.appendChild(html('<div class="muted">No polygon selected. Click a part or add a new polygon.</div>')); inspector.appendChild(wrap);
            return; }
          // Appearance
          wrap.appendChild(html('<div style="font-weight:600;margin:6px 0;">Appearance</div>'));
          const rLabel=document.createElement('div'); rLabel.className='prop'; rLabel.appendChild(html('<label>Label</label>')); const inLabel=document.createElement('input'); inLabel.style.width='100%'; inLabel.value=current.label||''; inLabel.oninput=(e)=>{ current.label=e.target.value; render(); }; rLabel.appendChild(inLabel); wrap.appendChild(rLabel);
          const rColor=document.createElement('div'); rColor.className='prop'; rColor.appendChild(html('<label>Label color</label>')); const inColor=document.createElement('input'); inColor.type='color'; inColor.value = (current.color && /^#/.test(current.color)) ? current.color : '#4b5b88'; inColor.onchange=(e)=>{ current.color=e.target.value; render(); }; rColor.appendChild(inColor); wrap.appendChild(rColor);
          const rFill=document.createElement('div'); rFill.className='prop'; rFill.appendChild(html('<label>Fill</label>')); const inFill=document.createElement('input'); inFill.type='color'; inFill.value = (current.fill && /^#/.test(current.fill)) ? current.fill : (state.ui.theme==='light'?'#ffffff':'#0f1427'); inFill.onchange=(e)=>{ current.fill=e.target.value; render(); }; rFill.appendChild(inFill); wrap.appendChild(rFill);
          const rStroke=document.createElement('div'); rStroke.className='prop'; rStroke.appendChild(html('<label>Stroke</label>')); const inStroke=document.createElement('input'); inStroke.type='color'; inStroke.value = (current.stroke && /^#/.test(current.stroke)) ? current.stroke : '#4b5b88'; inStroke.onchange=(e)=>{ current.stroke=e.target.value; render(); }; rStroke.appendChild(inStroke); wrap.appendChild(rStroke);
          const rSW=document.createElement('div'); rSW.className='prop'; rSW.appendChild(html('<label>Stroke width</label>')); const inSW=document.createElement('input'); inSW.type='number'; inSW.step='0.5'; inSW.min='0'; inSW.value=current.strokeWidth||2.5; inSW.onchange=(e)=>{ current.strokeWidth=parseFloat(e.target.value)||2.5; render(); }; rSW.appendChild(inSW); wrap.appendChild(rSW);
          // Behavior
          wrap.appendChild(html('<div style="font-weight:600;margin:10px 0 6px;">Behavior</div>'));
          const rowB=document.createElement('div'); rowB.className='prop'; rowB.appendChild(html('<label>Type</label>')); const selB=document.createElement('select'); ['emit','convert','absorb','pressure'].forEach(s=>{ const o=document.createElement('option'); o.value=s; o.textContent=s; if ((current.behavior||'emit')===s) o.selected=true; selB.appendChild(o); }); selB.onchange=(e)=>{ current.behavior=e.target.value; if (current.behavior==='emit') current.params={ chem:'A', amount:0.05 }; else if (current.behavior==='convert') current.params={ from:'A', to:'B', rate:0.4 }; else if (current.behavior==='absorb') current.params={ key:'toxin', rate:0.4 }; else if (current.behavior==='pressure') current.params={ amount:0.6 }; renderInspector(); }; rowB.appendChild(selB); wrap.appendChild(rowB);
          const p=current.params||{};
          if (current.behavior==='emit'){
            wrap.appendChild(html('<div class="prop"><label>Chem</label><input id="chem" style="width:100%"></div>'));
            wrap.appendChild(html('<div class="prop"><label>Amount</label><input id="amount" type="number" step="0.01"></div>'));
            setTimeout(()=>{ const c=wrap.querySelector('#chem'); const a=wrap.querySelector('#amount'); if(c&&a){ c.value=p.chem||'A'; a.value=p.amount||0.05; c.onchange=(e)=>{ current.params.chem=e.target.value; }; a.onchange=(e)=>{ current.params.amount=parseFloat(e.target.value)||0; } } },0);
          } else if (current.behavior==='convert'){
            wrap.appendChild(html('<div class="prop"><label>From</label><input id="from" style="width:100%"></div>'));
            wrap.appendChild(html('<div class="prop"><label>To</label><input id="to" style="width:100%"></div>'));
            wrap.appendChild(html('<div class="prop"><label>Rate</label><input id="rate" type="number" step="0.05" min="0" max="1"></div>'));
            setTimeout(()=>{ const f=wrap.querySelector('#from'), t=wrap.querySelector('#to'), r=wrap.querySelector('#rate'); if(f&&t&&r){ f.value=p.from||'A'; t.value=p.to||'B'; r.value=p.rate||0.4; f.onchange=(e)=>{ current.params.from=e.target.value; }; t.onchange=(e)=>{ current.params.to=e.target.value; }; r.onchange=(e)=>{ current.params.rate=parseFloat(e.target.value)||0; } } },0);
          } else if (current.behavior==='absorb'){
            wrap.appendChild(html('<div class="prop"><label>Key (chem id or tag)</label><input id="key" style="width:100%"></div>'));
            wrap.appendChild(html('<div class="prop"><label>Rate</label><input id="rate" type="number" step="0.05" min="0" max="1"></div>'));
            setTimeout(()=>{ const k=wrap.querySelector('#key'), r=wrap.querySelector('#rate'); if(k&&r){ k.value=p.key||'toxin'; r.value=p.rate||0.4; k.onchange=(e)=>{ current.params.key=e.target.value; }; r.onchange=(e)=>{ current.params.rate=parseFloat(e.target.value)||0; } } },0);
          } else if (current.behavior==='pressure'){
            wrap.appendChild(html('<div class="prop"><label>Amount</label><input id="amount" type="number" step="0.05"></div>'));
            setTimeout(()=>{ const a=wrap.querySelector('#amount'); if(a){ a.value=p.amount||0.6; a.onchange=(e)=>{ current.params.amount=parseFloat(e.target.value)||0; } } },0);
          }
          // Advanced rules (reuse same UI as nodes)
          wrap.appendChild(html('<div style="font-weight:600;margin:12px 0 6px;">Advanced rules</div>'));
          if (!Array.isArray(current.advancedRules)) current.advancedRules=[];
          const rulesWrap=document.createElement('div'); wrap.appendChild(rulesWrap);
          const addRow=document.createElement('div'); addRow.style.display='flex'; addRow.style.gap='6px'; addRow.style.alignItems='center';
          const selAdd=document.createElement('select'); ['whenChem','whenTag','whenPart','whenBetween','whenRandom','pulse','mix'].forEach(t=>{ const o=document.createElement('option'); o.value=t; o.textContent=t; selAdd.appendChild(o); });
          const btnAdd=document.createElement('button'); btnAdd.className='secondary'; btnAdd.textContent='+ add rule'; btnAdd.onclick=()=>{ const t=selAdd.value; if (t==='whenChem') current.advancedRules.push({ type:'whenChem', chem:'A', op:'>', value:0.5, action:{ type:'emit', chem:'B', amount:0.05 } }); else if (t==='whenTag') current.advancedRules.push({ type:'whenTag', tag:'nutrient', op:'>', value:0.5, action:{ type:'pressure', amount:0.5 } }); else if (t==='whenPart') current.advancedRules.push({ type:'whenPart', partId: (polys[0]?.id||''), op:'>', value:0.5, action:{ type:'emit', chem:'A', amount:0.05 } }); else if (t==='whenBetween') current.advancedRules.push({ type:'whenBetween', key:'A', isTag:false, min:0.2, max:0.8, action:{ type:'emit', chem:'B', amount:0.05 } }); else if (t==='whenRandom') current.advancedRules.push({ type:'whenRandom', op:'<', p:0.25, action:{ type:'emit', chem:'A', amount:0.05 } }); else if (t==='pulse') current.advancedRules.push({ type:'pulse', period:120, duty:40, offset:0, action:{ type:'emit', chem:'A', amount:0.05 } }); else if (t==='mix') current.advancedRules.push({ type:'mix', a:'A', b:'B', to:'C', rate:0.3 }); renderInspector(); };
          addRow.appendChild(selAdd); addRow.appendChild(btnAdd); wrap.appendChild(addRow);
          function actionEditor(parent, act){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Action</label>')); const sel=document.createElement('select'); ['emit','convert','absorb','pressure'].forEach(x=>{ const o=document.createElement('option'); o.value=x; o.textContent=x; if (act.type===x) o.selected=true; sel.appendChild(o); }); sel.onchange=(e)=>{ act.type=e.target.value; if (act.type==='emit'){ act.chem='B'; act.amount=0.05; } else if (act.type==='convert'){ act.from='A'; act.to='B'; act.rate=0.4; } else if (act.type==='absorb'){ act.key='toxin'; act.rate=0.4; } else if (act.type==='pressure'){ act.amount=0.6; } renderInspector(); }; row.appendChild(sel); parent.appendChild(row);
            const f=document.createElement('div'); f.style.marginLeft='10px'; if (act.type==='emit'){ f.appendChild(html('<div class="prop"><label>Chem</label><input id="chem"></div>')); f.appendChild(html('<div class="prop"><label>Amount</label><input id="amount" type="number" step="0.01"></div>')); setTimeout(()=>{ f.querySelector('#chem').value=act.chem||'B'; f.querySelector('#amount').value=act.amount||0.05; f.querySelector('#chem').onchange=(e)=>{ act.chem=e.target.value; }; f.querySelector('#amount').onchange=(e)=>{ act.amount=parseFloat(e.target.value)||0; }; },0); }
            else if (act.type==='convert'){ f.appendChild(html('<div class="prop"><label>From</label><input id="from"></div>')); f.appendChild(html('<div class="prop"><label>To</label><input id="to"></div>')); f.appendChild(html('<div class="prop"><label>Rate</label><input id="rate" type="number" step="0.05"></div>')); setTimeout(()=>{ f.querySelector('#from').value=act.from||'A'; f.querySelector('#to').value=act.to||'B'; f.querySelector('#rate').value=act.rate||0.4; f.querySelector('#from').onchange=(e)=>{ act.from=e.target.value; }; f.querySelector('#to').onchange=(e)=>{ act.to=e.target.value; }; f.querySelector('#rate').onchange=(e)=>{ act.rate=parseFloat(e.target.value)||0; }; },0); }
            else if (act.type==='absorb'){ f.appendChild(html('<div class="prop"><label>Key</label><input id="key"></div>')); const tagRow=document.createElement('div'); tagRow.className='prop'; tagRow.appendChild(html('<label style="opacity:0;">.</label>')); const tagSel=makeTagSelect('', (v)=>{ const key=f.querySelector('#key'); if (key){ key.value=v; act.key=v; } }); tagRow.appendChild(tagSel); f.appendChild(tagRow); f.appendChild(html('<div class="prop"><label>Rate</label><input id="rate" type="number" step="0.05"></div>')); setTimeout(()=>{ f.querySelector('#key').value=act.key||'toxin'; f.querySelector('#rate').value=act.rate||0.4; f.querySelector('#key').onchange=(e)=>{ act.key=e.target.value; }; f.querySelector('#rate').onchange=(e)=>{ act.rate=parseFloat(e.target.value)||0; }; },0); }
            else if (act.type==='pressure'){ f.appendChild(html('<div class="prop"><label>Amount</label><input id="amount" type="number" step="0.05"></div>')); setTimeout(()=>{ f.querySelector('#amount').value=act.amount||0.6; f.querySelector('#amount').onchange=(e)=>{ act.amount=parseFloat(e.target.value)||0; }; },0); }
            parent.appendChild(f);
          }
          (current.advancedRules||[]).forEach((r, idx)=>{
            const card=document.createElement('div'); card.className='card'; card.style.padding='8px'; card.style.margin='6px 0';
            const head=document.createElement('div'); head.style.display='flex'; head.style.justifyContent='space-between'; head.style.alignItems='center'; head.innerHTML=`<div style="font-weight:600;">Rule ${idx+1}: ${r.type}</div>`; const del=document.createElement('button'); del.className='secondary'; del.textContent='Delete'; del.onclick=()=>{ current.advancedRules.splice(idx,1); renderInspector(); }; head.appendChild(del); card.appendChild(head);
            if (r.type==='whenChem'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Chem</label>')); const inC=document.createElement('input'); inC.value=r.chem||'A'; inC.onchange=(e)=>{ r.chem=e.target.value; }; row.appendChild(inC); const opSel=document.createElement('select'); ['>','>=','<','<=','==','!='].forEach(op=>{ const o=document.createElement('option'); o.value=op; o.textContent=op; if ((r.op||'>')===op) o.selected=true; opSel.appendChild(o); }); opSel.style.marginLeft='6px'; opSel.onchange=(e)=>{ r.op=e.target.value; }; row.appendChild(opSel); const inV=document.createElement('input'); inV.type='number'; inV.step='0.05'; inV.value=r.value||0.5; inV.onchange=(e)=>{ r.value=parseFloat(e.target.value)||0; }; row.appendChild(inV); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'emit', chem:'B', amount:0.05 })); }
            else if (r.type==='whenTag'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Tag</label>')); const inT=document.createElement('input'); inT.value=r.tag||''; inT.onchange=(e)=>{ r.tag=e.target.value; }; const tagSel=makeTagSelect(r.tag||'', (v)=>{ inT.value=v; r.tag=v; }); row.appendChild(tagSel); row.appendChild(inT); const opSel=document.createElement('select'); ['>','>=','<','<=','==','!='].forEach(op=>{ const o=document.createElement('option'); o.value=op; o.textContent=op; if ((r.op||'>')===op) o.selected=true; opSel.appendChild(o); }); opSel.style.marginLeft='6px'; opSel.onchange=(e)=>{ r.op=e.target.value; }; row.appendChild(opSel); const inV=document.createElement('input'); inV.type='number'; inV.step='0.05'; inV.value=r.value||0.5; inV.onchange=(e)=>{ r.value=parseFloat(e.target.value)||0; }; row.appendChild(inV); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'pressure', amount:0.6 })); }
            else if (r.type==='whenPart'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Part</label>')); const sel=makePartSelect(polys, r.partId||'', (v)=>{ r.partId=v; renderInspector(); }); row.appendChild(sel);
              // Mode toggle: value compare vs action-style
              const modeWrap=document.createElement('div'); modeWrap.style.display='flex'; modeWrap.style.alignItems='center'; modeWrap.style.gap='6px'; modeWrap.style.marginTop='6px';
              const chk=document.createElement('input'); chk.type='checkbox'; chk.checked=!!r.useActionStyle; chk.onchange=()=>{ r.useActionStyle=!!chk.checked; renderInspector(); };
              modeWrap.appendChild(chk); modeWrap.appendChild(html('<label>Action style</label>'));
              card.appendChild(modeWrap);
              if (r.useActionStyle){
                // Read-only preview of the referenced part's current behavior instead of a second action picker
                const cond=document.createElement('div'); cond.className='prop';
                const ref = r.partId ? polyById(r.partId) : null;
                const beh = (ref && ref.behavior) ? ref.behavior : (r.lhsType||'emit');
                cond.appendChild(html(`<div class=\"muted\">When selected part does: <b>${beh}</b></div>`));
                card.appendChild(cond);
              } else {
                const opSel=document.createElement('select'); ['>','>=','<','<=','==','!='].forEach(op=>{ const o=document.createElement('option'); o.value=op; o.textContent=op; if ((r.op||'>')===op) o.selected=true; opSel.appendChild(o); }); opSel.style.marginLeft='6px'; opSel.onchange=(e)=>{ r.op=e.target.value; }; row.appendChild(opSel); const inV=document.createElement('input'); inV.type='number'; inV.step='0.05'; inV.value=r.value||0.5; inV.onchange=(e)=>{ r.value=parseFloat(e.target.value)||0; }; row.appendChild(inV);
              }
              const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl);
              actionEditor(card, r.action||(r.action={ type:'emit', chem:'A', amount:0.05 })); }
            else if (r.type==='whenBetween'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Key</label>')); const inK=document.createElement('input'); inK.value=r.key||'A'; inK.onchange=(e)=>{ r.key=e.target.value; }; const tagSel=makeTagSelect(r.isTag? (r.key||'') : '', (v)=>{ inK.value=v; r.key=v; r.isTag=true; chkTag.checked=true; }); row.appendChild(tagSel); row.appendChild(inK); const chkTag=document.createElement('input'); chkTag.type='checkbox'; chkTag.checked=!!r.isTag; chkTag.onchange=()=>{ r.isTag=!!chkTag.checked; }; row.appendChild(html('<label style="margin-left:6px;">is tag</label>')); row.appendChild(chkTag); const minI=document.createElement('input'); minI.type='number'; minI.step='0.05'; minI.value=r.min||0.2; minI.onchange=(e)=>{ r.min=parseFloat(e.target.value)||0; }; row.appendChild(html('<label style="margin-left:6px;">min</label>')); row.appendChild(minI); const maxI=document.createElement('input'); maxI.type='number'; maxI.step='0.05'; maxI.value=r.max||0.8; maxI.onchange=(e)=>{ r.max=parseFloat(e.target.value)||0; }; row.appendChild(html('<label style="margin-left:6px;">max</label>')); row.appendChild(maxI); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'emit', chem:'B', amount:0.05 })); }
            else if (r.type==='whenRandom'){ const row=document.createElement('div'); row.className='prop'; const opSel=document.createElement('select'); ['<','<=','>','>=','==','!='].forEach(op=>{ const o=document.createElement('option'); o.value=op; o.textContent=op; if ((r.op||'<')===op) o.selected=true; opSel.appendChild(o); }); const pI=document.createElement('input'); pI.type='number'; pI.step='0.01'; pI.min='0'; pI.max='1'; pI.value=r.p||0.25; pI.onchange=(e)=>{ r.p=parseFloat(e.target.value)||0; }; row.appendChild(html('<label>random</label>')); row.appendChild(opSel); row.appendChild(pI); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'emit', chem:'A', amount:0.05 })); }
            else if (r.type==='pulse'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Period</label>')); const pI=document.createElement('input'); pI.type='number'; pI.value=r.period||120; pI.onchange=(e)=>{ r.period=parseInt(e.target.value)||60; }; row.appendChild(pI); const dI=document.createElement('input'); dI.type='number'; dI.value=r.duty||40; dI.onchange=(e)=>{ r.duty=parseInt(e.target.value)||10; }; dI.style.marginLeft='6px'; row.appendChild(html('<label style="margin-left:6px;">Duty</label>')); row.appendChild(dI); const oI=document.createElement('input'); oI.type='number'; oI.value=r.offset||0; oI.onchange=(e)=>{ r.offset=parseInt(e.target.value)||0; }; oI.style.marginLeft='6px'; row.appendChild(html('<label style="margin-left:6px;">Offset</label>')); row.appendChild(oI); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'emit', chem:'A', amount:0.05 })); }
            else if (r.type==='mix'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>A</label>')); const aI=document.createElement('input'); aI.value=r.a||'A'; aI.onchange=(e)=>{ r.a=e.target.value; }; row.appendChild(aI); row.appendChild(html('<label style="margin-left:6px;">B</label>')); const bI=document.createElement('input'); bI.value=r.b||'B'; bI.onchange=(e)=>{ r.b=e.target.value; }; row.appendChild(bI); row.appendChild(html('<label style="margin-left:6px;">→</label>')); const tI=document.createElement('input'); tI.value=r.to||'C'; tI.onchange=(e)=>{ r.to=e.target.value; }; row.appendChild(tI); row.appendChild(html('<label style="margin-left:6px;">Rate</label>')); const rI=document.createElement('input'); rI.type='number'; rI.step='0.05'; rI.value=r.rate||0.3; rI.onchange=(e)=>{ r.rate=parseFloat(e.target.value)||0; }; row.appendChild(rI); card.appendChild(row); }
            rulesWrap.appendChild(card);
          });
          // Outgoing links for selected polygon
          // (Removed) outgoing link list since links are no longer user-managed.
          // Point inspector
          if (selectedPointIndex!=null && selectedPointIndex>=0 && selectedPointIndex<(current.points||[]).length){
            wrap.appendChild(html('<div style="font-weight:600;margin:12px 0 6px;">Selected point</div>'));
            const row=document.createElement('div'); row.className='row'; row.style.gap='6px';
            const xI=document.createElement('input'); xI.type='number'; xI.value=current.points[selectedPointIndex].x; xI.onchange=(e)=>{ current.points[selectedPointIndex].x = parseFloat(e.target.value)||0; render(); };
            const yI=document.createElement('input'); yI.type='number'; yI.value=current.points[selectedPointIndex].y; yI.onchange=(e)=>{ current.points[selectedPointIndex].y = parseFloat(e.target.value)||0; render(); };
            const del=document.createElement('button'); del.className='secondary'; del.textContent='Delete'; del.onclick=()=>{ current.points.splice(selectedPointIndex,1); selectedPointIndex=null; render(); renderInspector(); };
            row.appendChild(html('<label>X</label>')); row.appendChild(xI); row.appendChild(html('<label>Y</label>')); row.appendChild(yI); row.appendChild(del);
            wrap.appendChild(row);
          }
          // Polygon-level actions
          const actions=document.createElement('div'); actions.style.display='flex'; actions.style.gap='6px'; actions.style.marginTop='8px';
          const btnNew=document.createElement('button'); btnNew.className='secondary'; btnNew.textContent='+ New polygon'; btnNew.onclick=()=>{ const id='poly'+(++polySeq); polys.push({ id, points:[], closed:true, curved:true, fill:(state.ui.theme==='light'?'#ffffff':'#0f1427'), stroke:'#4b5b88', strokeWidth:2.5, label:`Part ${polys.length+1}`, color:'#4b5b88', behavior:'emit', params:{ chem:'A', amount:0.05 }, advancedRules:[] }); selectedPolyId=id; selectedPointIndex=null; render(); renderInspector(); };
          const btnDelete=document.createElement('button'); btnDelete.className='secondary'; btnDelete.textContent='Delete polygon'; btnDelete.onclick=()=>{ if (!current) return; polys = polys.filter(p=>p.id!==current.id); links = links.filter(l=>l.from?.id!==current.id && l.to?.id!==current.id); selectedPolyId = polys[0]?.id || null; selectedPointIndex=null; render(); renderInspector(); };
          actions.appendChild(btnNew); actions.appendChild(btnDelete); wrap.appendChild(actions);
          inspector.appendChild(wrap);
          return;
        }
        // Shapes inspector
        if (!selectedId){ inspector.appendChild(html('<div class="muted">No shape selected.</div>')); return; }
        const n=nodeById(selectedId); if (!n) return; const wrap=document.createElement('div');
        // Appearance
        wrap.appendChild(html('<div style="font-weight:600;margin:6px 0;">Appearance</div>'));
        const row1=document.createElement('div'); row1.className='prop'; row1.appendChild(html('<label>Label</label>')); const inLabel=document.createElement('input'); inLabel.style.width='100%'; inLabel.value=n.label||''; inLabel.oninput=(e)=>{ n.label=e.target.value; render(); }; row1.appendChild(inLabel); wrap.appendChild(row1);
        const row2=document.createElement('div'); row2.className='prop'; row2.appendChild(html('<label>Color</label>')); const inColor=document.createElement('input'); inColor.type='color'; inColor.value = (n.color && /^#/.test(n.color)) ? n.color : '#4b5b88'; inColor.onchange=(e)=>{ n.color=e.target.value; render(); }; row2.appendChild(inColor); wrap.appendChild(row2);
        const row3=document.createElement('div'); row3.className='prop'; row3.appendChild(html('<label>Shape</label>')); const selShape=document.createElement('select'); ['rect','circle','triangle','hex'].forEach(s=>{ const o=document.createElement('option'); o.value=s; o.textContent=s; if (n.shape===s) o.selected=true; selShape.appendChild(o); }); selShape.onchange=(e)=>{ n.shape=e.target.value; render(); }; row3.appendChild(selShape); wrap.appendChild(row3);
        const row4=document.createElement('div'); row4.className='prop'; row4.appendChild(html('<label>Width</label>')); const inW=document.createElement('input'); inW.type='number'; inW.value=n.w; inW.onchange=(e)=>{ n.w=Math.max(40, Number(e.target.value)||n.w); render(); }; row4.appendChild(inW); const row4b=document.createElement('div'); row4b.className='prop'; row4b.appendChild(html('<label>Height</label>')); const inH=document.createElement('input'); inH.type='number'; inH.value=n.h; inH.onchange=(e)=>{ n.h=Math.max(40, Number(e.target.value)||n.h); render(); }; row4b.appendChild(inH); wrap.appendChild(row4); wrap.appendChild(row4b);
        // Behavior
        wrap.appendChild(html('<div style="font-weight:600;margin:10px 0 6px;">Behavior</div>'));
        const rowB=document.createElement('div'); rowB.className='prop'; rowB.appendChild(html('<label>Type</label>')); const selB=document.createElement('select'); ['emit','convert','absorb','pressure'].forEach(s=>{ const o=document.createElement('option'); o.value=s; o.textContent=s; if (n.behavior===s) o.selected=true; selB.appendChild(o); }); selB.onchange=(e)=>{ n.behavior=e.target.value; // reset params to sensible defaults
          if (n.behavior==='emit') n.params={ chem:'A', amount:0.05 }; else if (n.behavior==='convert') n.params={ from:'A', to:'B', rate:0.4 }; else if (n.behavior==='absorb') n.params={ key:'toxin', rate:0.4 }; else if (n.behavior==='pressure') n.params={ amount:0.6 }; renderInspector(); }; rowB.appendChild(selB); wrap.appendChild(rowB);
        const p=n.params||{};
        if (n.behavior==='emit'){
          wrap.appendChild(html('<div class="prop"><label>Chem</label><input id="chem" style="width:100%"></div>'));
          wrap.appendChild(html('<div class="prop"><label>Amount</label><input id="amount" type="number" step="0.01"></div>'));
          wrap.querySelector('#chem').value=p.chem||'A'; wrap.querySelector('#amount').value=p.amount||0.05;
          wrap.querySelector('#chem').onchange=(e)=>{ n.params.chem=e.target.value; }; wrap.querySelector('#amount').onchange=(e)=>{ n.params.amount=parseFloat(e.target.value)||0; };
        } else if (n.behavior==='convert'){
          wrap.appendChild(html('<div class="prop"><label>From</label><input id="from" style="width:100%"></div>'));
          wrap.appendChild(html('<div class="prop"><label>To</label><input id="to" style="width:100%"></div>'));
          wrap.appendChild(html('<div class="prop"><label>Rate</label><input id="rate" type="number" step="0.05" min="0" max="1"></div>'));
          wrap.querySelector('#from').value=p.from||'A'; wrap.querySelector('#to').value=p.to||'B'; wrap.querySelector('#rate').value=p.rate||0.4;
          wrap.querySelector('#from').onchange=(e)=>{ n.params.from=e.target.value; }; wrap.querySelector('#to').onchange=(e)=>{ n.params.to=e.target.value; }; wrap.querySelector('#rate').onchange=(e)=>{ n.params.rate=parseFloat(e.target.value)||0; };
        } else if (n.behavior==='absorb'){
          wrap.appendChild(html('<div class="prop"><label>Key (chem id or tag)</label><input id="key" style="width:100%"></div>'));
          wrap.appendChild(html('<div class="prop"><label>Rate</label><input id="rate" type="number" step="0.05" min="0" max="1"></div>'));
          wrap.querySelector('#key').value=p.key||'toxin'; wrap.querySelector('#rate').value=p.rate||0.4;
          wrap.querySelector('#key').onchange=(e)=>{ n.params.key=e.target.value; }; wrap.querySelector('#rate').onchange=(e)=>{ n.params.rate=parseFloat(e.target.value)||0; };
        } else if (n.behavior==='pressure'){
          wrap.appendChild(html('<div class="prop"><label>Amount</label><input id="amount" type="number" step="0.05"></div>'));
          wrap.querySelector('#amount').value=p.amount||0.6; wrap.querySelector('#amount').onchange=(e)=>{ n.params.amount=parseFloat(e.target.value)||0; };
        }
        const del=document.createElement('button'); del.className='secondary'; del.textContent='Delete Shape'; del.onclick=()=>{ nodes = nodes.filter(x=>x.id!==n.id); links = links.filter(l=>l.from.id!==n.id && l.to.id!==n.id); selectedId=null; render(); renderInspector(); };
        wrap.appendChild(del);
        // Advanced rules
        wrap.appendChild(html('<div style="font-weight:600;margin:12px 0 6px;">Advanced rules</div>'));
        if (!Array.isArray(n.advancedRules)) n.advancedRules=[];
        const rulesWrap=document.createElement('div'); wrap.appendChild(rulesWrap);
        const addRow=document.createElement('div'); addRow.style.display='flex'; addRow.style.gap='6px'; addRow.style.alignItems='center';
        const selAdd=document.createElement('select'); ['whenChem','whenTag','whenPart','whenBetween','whenRandom','pulse','mix'].forEach(t=>{ const o=document.createElement('option'); o.value=t; o.textContent=t; selAdd.appendChild(o); });
        const btnAdd=document.createElement('button'); btnAdd.className='secondary'; btnAdd.textContent='+ add rule'; btnAdd.onclick=()=>{ const t=selAdd.value; if (t==='whenChem') n.advancedRules.push({ type:'whenChem', chem:'A', op:'>', value:0.5, action:{ type:'emit', chem:'B', amount:0.05 } });
          else if (t==='whenTag') n.advancedRules.push({ type:'whenTag', tag:'nutrient', op:'>', value:0.5, action:{ type:'pressure', amount:0.5 } });
          else if (t==='whenPart') n.advancedRules.push({ type:'whenPart', partId: (nodes[0]?.id||''), op:'>', value:0.5, action:{ type:'emit', chem:'A', amount:0.05 } });
          else if (t==='whenBetween') n.advancedRules.push({ type:'whenBetween', key:'A', isTag:false, min:0.2, max:0.8, action:{ type:'emit', chem:'B', amount:0.05 } });
          else if (t==='whenRandom') n.advancedRules.push({ type:'whenRandom', op:'<', p:0.25, action:{ type:'emit', chem:'A', amount:0.05 } });
          else if (t==='pulse') n.advancedRules.push({ type:'pulse', period:120, duty:40, offset:0, action:{ type:'emit', chem:'A', amount:0.05 } });
          else if (t==='mix') n.advancedRules.push({ type:'mix', a:'A', b:'B', to:'C', rate:0.3 }); renderInspector(); };
        addRow.appendChild(selAdd); addRow.appendChild(btnAdd); wrap.appendChild(addRow);
        function actionEditor(parent, act){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Action</label>')); const sel=document.createElement('select'); ['emit','convert','absorb','pressure'].forEach(x=>{ const o=document.createElement('option'); o.value=x; o.textContent=x; if (act.type===x) o.selected=true; sel.appendChild(o); }); sel.onchange=(e)=>{ act.type=e.target.value; if (act.type==='emit'){ act.chem='B'; act.amount=0.05; } else if (act.type==='convert'){ act.from='A'; act.to='B'; act.rate=0.4; } else if (act.type==='absorb'){ act.key='toxin'; act.rate=0.4; } else if (act.type==='pressure'){ act.amount=0.6; } renderInspector(); }; row.appendChild(sel); parent.appendChild(row);
          const f=document.createElement('div'); f.style.marginLeft='10px'; if (act.type==='emit'){ f.appendChild(html('<div class="prop"><label>Chem</label><input id="chem"></div>')); f.appendChild(html('<div class="prop"><label>Amount</label><input id="amount" type="number" step="0.01"></div>')); setTimeout(()=>{ f.querySelector('#chem').value=act.chem||'B'; f.querySelector('#amount').value=act.amount||0.05; f.querySelector('#chem').onchange=(e)=>{ act.chem=e.target.value; }; f.querySelector('#amount').onchange=(e)=>{ act.amount=parseFloat(e.target.value)||0; }; },0); }
          else if (act.type==='convert'){ f.appendChild(html('<div class="prop"><label>From</label><input id="from"></div>')); f.appendChild(html('<div class="prop"><label>To</label><input id="to"></div>')); f.appendChild(html('<div class="prop"><label>Rate</label><input id="rate" type="number" step="0.05"></div>')); setTimeout(()=>{ f.querySelector('#from').value=act.from||'A'; f.querySelector('#to').value=act.to||'B'; f.querySelector('#rate').value=act.rate||0.4; f.querySelector('#from').onchange=(e)=>{ act.from=e.target.value; }; f.querySelector('#to').onchange=(e)=>{ act.to=e.target.value; }; f.querySelector('#rate').onchange=(e)=>{ act.rate=parseFloat(e.target.value)||0; }; },0); }
          else if (act.type==='absorb'){ f.appendChild(html('<div class="prop"><label>Key</label><input id="key"></div>')); const tagRow=document.createElement('div'); tagRow.className='prop'; tagRow.appendChild(html('<label style="opacity:0;">.</label>')); const tagSel=makeTagSelect('', (v)=>{ const key=f.querySelector('#key'); if (key){ key.value=v; act.key=v; } }); tagRow.appendChild(tagSel); f.appendChild(tagRow); f.appendChild(html('<div class="prop"><label>Rate</label><input id="rate" type="number" step="0.05"></div>')); setTimeout(()=>{ f.querySelector('#key').value=act.key||'toxin'; f.querySelector('#rate').value=act.rate||0.4; f.querySelector('#key').onchange=(e)=>{ act.key=e.target.value; }; f.querySelector('#rate').onchange=(e)=>{ act.rate=parseFloat(e.target.value)||0; }; },0); }
          else if (act.type==='pressure'){ f.appendChild(html('<div class="prop"><label>Amount</label><input id="amount" type="number" step="0.05"></div>')); setTimeout(()=>{ f.querySelector('#amount').value=act.amount||0.6; f.querySelector('#amount').onchange=(e)=>{ act.amount=parseFloat(e.target.value)||0; }; },0); }
          parent.appendChild(f);
        }
        n.advancedRules.forEach((r, idx)=>{
          const card=document.createElement('div'); card.className='card'; card.style.padding='8px'; card.style.margin='6px 0';
          const head=document.createElement('div'); head.style.display='flex'; head.style.justifyContent='space-between'; head.style.alignItems='center'; head.innerHTML=`<div style="font-weight:600;">Rule ${idx+1}: ${r.type}</div>`; const del=document.createElement('button'); del.className='secondary'; del.textContent='Delete'; del.onclick=()=>{ n.advancedRules.splice(idx,1); renderInspector(); }; head.appendChild(del); card.appendChild(head);
          if (r.type==='whenChem'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Chem</label>')); const inC=document.createElement('input'); inC.value=r.chem||'A'; inC.onchange=(e)=>{ r.chem=e.target.value; }; row.appendChild(inC); const opSel=document.createElement('select'); ['>','>=','<','<=','==','!='].forEach(op=>{ const o=document.createElement('option'); o.value=op; o.textContent=op; if ((r.op||'>')===op) o.selected=true; opSel.appendChild(o); }); opSel.style.marginLeft='6px'; opSel.onchange=(e)=>{ r.op=e.target.value; }; row.appendChild(opSel); const inV=document.createElement('input'); inV.type='number'; inV.step='0.05'; inV.value=r.value||0.5; inV.onchange=(e)=>{ r.value=parseFloat(e.target.value)||0; }; row.appendChild(inV); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'emit', chem:'B', amount:0.05 })); }
          else if (r.type==='whenTag'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Tag</label>')); const inT=document.createElement('input'); inT.value=r.tag||''; inT.onchange=(e)=>{ r.tag=e.target.value; }; const tagSel=makeTagSelect(r.tag||'', (v)=>{ inT.value=v; r.tag=v; }); row.appendChild(tagSel); row.appendChild(inT); const opSel=document.createElement('select'); ['>','>=','<','<=','==','!='].forEach(op=>{ const o=document.createElement('option'); o.value=op; o.textContent=op; if ((r.op||'>')===op) o.selected=true; opSel.appendChild(o); }); opSel.style.marginLeft='6px'; opSel.onchange=(e)=>{ r.op=e.target.value; }; row.appendChild(opSel); const inV=document.createElement('input'); inV.type='number'; inV.step='0.05'; inV.value=r.value||0.5; inV.onchange=(e)=>{ r.value=parseFloat(e.target.value)||0; }; row.appendChild(inV); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'pressure', amount:0.6 })); }
          else if (r.type==='whenPart'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Part</label>')); const sel=makePartSelect(nodes, r.partId||'', (v)=>{ r.partId=v; renderInspector(); }); row.appendChild(sel);
            const modeWrap=document.createElement('div'); modeWrap.style.display='flex'; modeWrap.style.alignItems='center'; modeWrap.style.gap='6px'; modeWrap.style.marginTop='6px';
            const chk=document.createElement('input'); chk.type='checkbox'; chk.checked=!!r.useActionStyle; chk.onchange=()=>{ r.useActionStyle=!!chk.checked; renderInspector(); };
            modeWrap.appendChild(chk); modeWrap.appendChild(html('<label>Action style</label>')); card.appendChild(modeWrap);
            if (r.useActionStyle){ const cond=document.createElement('div'); cond.className='prop'; const ref = r.partId ? nodeById(r.partId) : null; const beh=(ref && ref.behavior) ? ref.behavior : (r.lhsType||'emit'); cond.appendChild(html(`<div class="muted">When selected part does: <b>${beh}</b></div>`)); card.appendChild(cond); }
            else { const opSel=document.createElement('select'); ['>','>=','<','<=','==','!='].forEach(op=>{ const o=document.createElement('option'); o.value=op; o.textContent=op; if ((r.op||'>')===op) o.selected=true; opSel.appendChild(o); }); opSel.style.marginLeft='6px'; opSel.onchange=(e)=>{ r.op=e.target.value; }; row.appendChild(opSel); const inV=document.createElement('input'); inV.type='number'; inV.step='0.05'; inV.value=r.value||0.5; inV.onchange=(e)=>{ r.value=parseFloat(e.target.value)||0; }; row.appendChild(inV); }
            actionEditor(card, r.action||(r.action={ type:'emit', chem:'A', amount:0.05 })); }
          else if (r.type==='whenBetween'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Key</label>')); const inK=document.createElement('input'); inK.value=r.key||'A'; inK.onchange=(e)=>{ r.key=e.target.value; }; const tagSel=makeTagSelect(r.isTag? (r.key||'') : '', (v)=>{ inK.value=v; r.key=v; r.isTag=true; chkTag.checked=true; }); row.appendChild(tagSel); row.appendChild(inK); const chkTag=document.createElement('input'); chkTag.type='checkbox'; chkTag.checked=!!r.isTag; chkTag.onchange=()=>{ r.isTag=!!chkTag.checked; }; row.appendChild(html('<label style=\"margin-left:6px;\">is tag</label>')); row.appendChild(chkTag); const minI=document.createElement('input'); minI.type='number'; minI.step='0.05'; minI.value=r.min||0.2; minI.onchange=(e)=>{ r.min=parseFloat(e.target.value)||0; }; row.appendChild(html('<label style=\"margin-left:6px;\">min</label>')); row.appendChild(minI); const maxI=document.createElement('input'); maxI.type='number'; maxI.step='0.05'; maxI.value=r.max||0.8; maxI.onchange=(e)=>{ r.max=parseFloat(e.target.value)||0; }; row.appendChild(html('<label style=\"margin-left:6px;\">max</label>')); row.appendChild(maxI); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'emit', chem:'B', amount:0.05 })); }
          else if (r.type==='whenRandom'){ const row=document.createElement('div'); row.className='prop'; const opSel=document.createElement('select'); ['<','<=','>','>=','==','!='].forEach(op=>{ const o=document.createElement('option'); o.value=op; o.textContent=op; if ((r.op||'<')===op) o.selected=true; opSel.appendChild(o); }); const pI=document.createElement('input'); pI.type='number'; pI.step='0.01'; pI.min='0'; pI.max='1'; pI.value=r.p||0.25; pI.onchange=(e)=>{ r.p=parseFloat(e.target.value)||0; }; row.appendChild(html('<label>random</label>')); row.appendChild(opSel); row.appendChild(pI); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'emit', chem:'A', amount:0.05 })); }
          else if (r.type==='pulse'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>Period</label>')); const pI=document.createElement('input'); pI.type='number'; pI.value=r.period||120; pI.onchange=(e)=>{ r.period=parseInt(e.target.value)||60; }; row.appendChild(pI); const dI=document.createElement('input'); dI.type='number'; dI.value=r.duty||40; dI.onchange=(e)=>{ r.duty=parseInt(e.target.value)||10; }; dI.style.marginLeft='6px'; row.appendChild(html('<label style=\"margin-left:6px;\">Duty</label>')); row.appendChild(dI); const oI=document.createElement('input'); oI.type='number'; oI.value=r.offset||0; oI.onchange=(e)=>{ r.offset=parseInt(e.target.value)||0; }; oI.style.marginLeft='6px'; row.appendChild(html('<label style=\"margin-left:6px;\">Offset</label>')); row.appendChild(oI); card.appendChild(row); const thenLbl=document.createElement('div'); thenLbl.className='muted'; thenLbl.style.margin='6px 0 4px'; thenLbl.textContent='Then'; card.appendChild(thenLbl); actionEditor(card, r.action||(r.action={ type:'emit', chem:'A', amount:0.05 })); }
          else if (r.type==='mix'){ const row=document.createElement('div'); row.className='prop'; row.appendChild(html('<label>A</label>')); const aI=document.createElement('input'); aI.value=r.a||'A'; aI.onchange=(e)=>{ r.a=e.target.value; }; row.appendChild(aI); row.appendChild(html('<label style="margin-left:6px;">B</label>')); const bI=document.createElement('input'); bI.value=r.b||'B'; bI.onchange=(e)=>{ r.b=e.target.value; }; row.appendChild(bI); row.appendChild(html('<label style="margin-left:6px;">→</label>')); const tI=document.createElement('input'); tI.value=r.to||'C'; tI.onchange=(e)=>{ r.to=e.target.value; }; row.appendChild(tI); row.appendChild(html('<label style="margin-left:6px;">Rate</label>')); const rI=document.createElement('input'); rI.type='number'; rI.step='0.05'; rI.value=r.rate||0.3; rI.onchange=(e)=>{ r.rate=parseFloat(e.target.value)||0; }; row.appendChild(rI); card.appendChild(row); }
          rulesWrap.appendChild(card);
        });
        // List outgoing links for quick removal
        const outList=document.createElement('div'); outList.style.marginTop='8px'; const outs=links.filter(l=>l.from.id===n.id); if (outs.length){ outList.appendChild(html('<div class="muted">Outgoing links:</div>')); outs.forEach((l,i)=>{ const target=nodeById(l.to.id); const btn=document.createElement('button'); btn.className='secondary'; btn.textContent=`→ ${target?.label||l.to.id} (${l.from.a}→${l.to.a})`; btn.style.display='block'; btn.style.margin='2px 0'; btn.onclick=()=>{ const idx=links.indexOf(l); if (idx>=0) links.splice(idx,1); render(); renderInspector(); }; outList.appendChild(btn); }); }
        wrap.appendChild(outList);
        inspector.appendChild(wrap);
      }
      // Events
      function onMouseMove(e){
        if (diagramMode==='polygon'){
          if (draggingPoint){ const rect=svg.getBoundingClientRect(); const x=e.clientX-rect.left, y=e.clientY-rect.top; const poly = polyById(draggingPoint.polyId); if (poly && poly.points[draggingPoint.index]){ poly.points[draggingPoint.index].x=x; poly.points[draggingPoint.index].y=y; render(); } }
          else if (dragPolyAll){ const rect=svg.getBoundingClientRect(); const x=e.clientX-rect.left, y=e.clientY-rect.top; const dx=x-dragPolyAll.startX, dy=y-dragPolyAll.startY; const poly = polyById(dragPolyAll.polyId); if (poly){ poly.points = dragPolyAll.orig.map(p=>({ x: p.x+dx, y: p.y+dy })); render(); } }
          return;
        }
        if (!dragging) return; const n=nodeById(dragging.id); if (!n) return; const dx=e.clientX - dragging.ox; const dy=e.clientY - dragging.oy; n.x = dragging.x + dx; n.y = dragging.y + dy; render(); }
    function onMouseUp(){ if (diagramMode==='polygon'){
  // No auto-connect; handled implicitly.
      draggingPoint=null; dragPolyAll=null; return; }
        if (dragging){ const n=nodeById(dragging.id); if (n){ const threshold=24; // snap distance for connection
            // find closest neighbor
            let best=null, bestD=Infinity; nodes.forEach(o=>{ if (o.id===n.id) return; const d=edgeDistance(n,o); if (d<bestD){ best=o; bestD=d; } });
            if (best && bestD<=threshold){ const ch=chooseAnchor(n,best); if (!linkExists(n.id, best.id)) links.push({ from:{ id:n.id, a: ch.from }, to:{ id: best.id, a: ch.to } }); }
          }
        }
        dragging=null; }
  window.addEventListener('mousemove', onMouseMove); window.addEventListener('mouseup', onMouseUp);
      // SVG interactions per mode
      svg.addEventListener('mousedown', (e)=>{
        if (diagramMode==='polygon'){
          const rect=svg.getBoundingClientRect(); const x=e.clientX-rect.left, y=e.clientY-rect.top;
          const current = selectedPolyId ? polyById(selectedPolyId) : null;
          if (current){ const near = nearestPoint(current, x,y); if (near.index>=0 && near.dist<=10){ draggingPoint = { polyId: current.id, index: near.index }; selectedPointIndex = near.index; renderInspector(); return; }
            // otherwise, add a new point; reject if self-intersection introduced
            const testPt = { x, y }; current.points.push(testPt); if (polySelfIntersects(current)){ current.points.pop(); } else { selectedPointIndex = current.points.length-1; } render(); renderInspector(); return; }
          // If no current, create a new polygon
          const id='poly'+(++polySeq); const np={ id, points:[{x,y}], closed:true, curved:true, fill:(state.ui.theme==='light'?'#ffffff':'#0f1427'), stroke:'#4b5b88', strokeWidth:2.5, label:`Part ${polys.length+1}`, color:'#4b5b88', behavior:'emit', params:{ chem:'A', amount:0.05 }, advancedRules:[] }; polys.push(np); selectedPolyId=id; selectedPointIndex=0; render(); renderInspector(); return;
        }
      });
      svg.addEventListener('click', ()=>{ if (diagramMode==='polygon'){ selectedPolyId=null; selectedPointIndex=null; render(); renderInspector(); return; } selectedId=null; render(); renderInspector(); });
      // Initial render
      renderPalette(); render(); renderInspector(); document.body.appendChild(overlay);
  // teardown
  function cleanup(){ window.removeEventListener('mousemove', onMouseMove); window.removeEventListener('mouseup', onMouseUp); window.removeEventListener('resize', layout); overlay.remove(); }
  btnClose.onclick=()=> cleanup();
  // Save
      btnSave.onclick=()=>{
        const lines=[]; function actionToLine(a){ if (!a||!a.type) return ''; if (a.type==='emit') return `emit ${a.chem||'B'} ${Number(a.amount||0).toFixed(3)}`; if (a.type==='convert') return `convert ${a.from||'A'}->${a.to||'B'} ${Number(a.rate||0).toFixed(3)}`; if (a.type==='absorb') return `absorb ${a.key||'toxin'} ${Number(a.rate||0).toFixed(2)}`; if (a.type==='pressure') return `pressure ${Number(a.amount||0).toFixed(2)}`; return ''; }
        function whenLineFromRule(r){
          if (!r) return '';
          if (r.type==='whenChem'){ const act=actionToLine(r.action); const op=r.op||'>';
            return act? `when ${r.chem||'A'} ${op} ${Number(r.value||0).toFixed(2)} then ${act}`:''; }
          if (r.type==='whenTag'){ const act=actionToLine(r.action); const op=r.op||'>';
            return act? `when tag:${r.tag||'nutrient'} ${op} ${Number(r.value||0).toFixed(2)} then ${act}`:''; }
          if (r.type==='whenPart'){ const act=actionToLine(r.action); const pid=r.partId||''; let name='';
            if (pid){ const poly = (typeof polyById==='function') ? polyById(pid) : null; const node = (typeof nodeById==='function') ? nodeById(pid) : null; const label=(poly&&poly.label)|| (node&&node.label) || pid; name = String(label).trim(); }
            if (!act || !name) return '';
            if (r.useActionStyle){
              // Infer lhs type from the referenced part's behavior
              let lhs = 'emit';
              const refPoly = (typeof polyById==='function') ? polyById(pid) : null;
              const refNode = (!refPoly && typeof nodeById==='function') ? nodeById(pid) : null;
              if (refPoly && refPoly.behavior) lhs = refPoly.behavior;
              else if (refNode && refNode.behavior) lhs = refNode.behavior;
              else if (r.lhsType) lhs = r.lhsType;
              return `when part:${name} do ${lhs} then ${act}`;
            }
            return `when part:${name} ${r.op||'>'} ${Number(r.value||0).toFixed(2)} then ${act}`; }
          if (r.type==='whenBetween'){ const act=actionToLine(r.action); const key=(r.isTag?'tag:':'')+(r.key||'A');
            return act? `when ${key} between ${Number(r.min||0).toFixed(2)} ${Number(r.max||0).toFixed(2)} then ${act}`:''; }
          if (r.type==='whenRandom'){ const act=actionToLine(r.action); const op=r.op||'<'; const p=Number(r.p||0).toFixed(2);
            return act? `when random ${op} ${p} then ${act}`:''; }
          if (r.type==='pulse'){ const act=actionToLine(r.action); const header=`pulse ${parseInt(r.period||120)} ${parseInt(r.duty||40)} ${parseInt(r.offset||0)}`; return act? `${header}\nwhen pulse then ${act}`: header; }
          if (r.type==='mix'){ return `mix ${r.a||'A'}+${r.b||'B'}->${r.to||'C'} ${Number(r.rate||0).toFixed(3)}`; }
          return '';
        }
        if (diagramMode==='polygon'){
          // Multi-part codegen using DAG order over polys
          function incomingOf(id){ return links.filter(l=>l.to?.id===id).map(l=>l.from.id); }
          function outgoingOf(id){ return links.filter(l=>l.from?.id===id).map(l=>l.to.id); }
          const roots = polys.filter(p=> incomingOf(p.id).length===0);
          const order=[]; const visited=new Set();
          function visit(id){ if (visited.has(id)) return; visited.add(id); order.push(id); outgoingOf(id).forEach(visit); }
          roots.forEach(p=>visit(p.id)); polys.forEach(p=>{ if (!visited.has(p.id)) order.push(p.id); });
          // Recompute order using implicit adjacency graph
          const adj = buildAdjacency();
          const visitedImp = new Set(); const ordered=[];
          function dfs(id){ if (visitedImp.has(id)) return; visitedImp.add(id); ordered.push(id); (adj.get(id)||[]).forEach(nid=>dfs(nid)); }
          // Start from polygons sorted by angle around global centroid for deterministic output
          const gcx = polys.reduce((s,p)=>s+polyBBox(p).cx,0)/Math.max(1,polys.length);
          const gcy = polys.reduce((s,p)=>s+polyBBox(p).cy,0)/Math.max(1,polys.length);
          polys.slice().sort((a,b)=>{ const Aa=Math.atan2(polyBBox(a).cy-gcy, polyBBox(a).cx-gcx); const Ba=Math.atan2(polyBBox(b).cy-gcy, polyBBox(b).cx-gcx); return Aa-Ba; }).forEach(p=>dfs(p.id));
          for (const id of ordered){ const poly = polyById(id); if (!poly) continue; const p=poly.params||{}; if (poly.behavior==='emit' && p.chem){ lines.push(`emit ${p.chem} ${Number(p.amount||0).toFixed(3)}`); } else if (poly.behavior==='convert' && p.from && p.to){ lines.push(`convert ${p.from}->${p.to} ${Number(p.rate||0).toFixed(3)}`); } else if (poly.behavior==='absorb' && p.key){ lines.push(`absorb ${p.key} ${Number(p.rate||0).toFixed(2)}`); } else if (poly.behavior==='pressure'){ lines.push(`pressure ${Number(p.amount||0).toFixed(2)}`); }
            (poly.advancedRules||[]).forEach(r=>{ const w=whenLineFromRule(r); if (w){ if (w.includes('\n')) w.split('\n').forEach(x=>lines.push(x)); else lines.push(w); } }); }
          item.diagram = { ...(item.diagram||{}), mode: 'polygon', polys, links: [], nodes };
        } else {
          // Shapes codegen: DAG traversal from nodes with no incoming
          function incomingOf(id){ return links.filter(l=>l.to.id===id).map(l=>l.from.id); }
          function outgoingOf(id){ return links.filter(l=>l.from.id===id).map(l=>l.to.id); }
          const roots = nodes.filter(n=> incomingOf(n.id).length===0);
          const order=[]; const visited=new Set();
          function visit(id){ if (visited.has(id)) return; visited.add(id); order.push(id); outgoingOf(id).forEach(visit); }
          roots.forEach(n=>visit(n.id)); nodes.forEach(n=>{ if (!visited.has(n.id)) order.push(n.id); });
          for (const id of order){ const n=nodeById(id); if (!n) continue; const p=n.params||{}; if (n.behavior==='emit' && p.chem){ lines.push(`emit ${p.chem} ${Number(p.amount||0).toFixed(3)}`); } else if (n.behavior==='convert' && p.from && p.to){ lines.push(`convert ${p.from}->${p.to} ${Number(p.rate||0).toFixed(3)}`); } else if (n.behavior==='absorb' && p.key){ lines.push(`absorb ${p.key} ${Number(p.rate||0).toFixed(2)}`); } else if (n.behavior==='pressure'){ lines.push(`pressure ${Number(p.amount||0).toFixed(2)}`); }
            if (Array.isArray(n.advancedRules)){
              n.advancedRules.forEach(r=>{ const w=whenLineFromRule(r); if (w){ if (w.includes('\n')) w.split('\n').forEach(x=>lines.push(x)); else lines.push(w); } });
            }
          }
          item.diagram = { mode: 'shapes', nodes, links };
        }
        item.dsl = lines.join('\n');
        if (typeof onSaved==='function') onSaved();
        markDirty();
  // cleanup listeners
  cleanup();
      };
    }
    function parseDSLToBlocks(dsl){
      const blocks = [];
      const lines = (dsl||'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
      for (const ln of lines){
        if (/^emit\s+/i.test(ln)){
          const m = ln.match(/^emit\s+(\S+)\s+([0-9.]+)/i); if (m) blocks.push({ type:'emit', chem:m[1], amount:parseFloat(m[2])||0 });
        } else if (/^convert\s+/i.test(ln)){
          const m = ln.match(/^convert\s+(\S+)->(\S+)\s+([0-9.]+)/i); if (m) blocks.push({ type:'convert', from:m[1], to:m[2], rate:parseFloat(m[3])||0 });
        } else if (/^pressure\s+/i.test(ln)){
          const m = ln.match(/^pressure\s+([0-9.]+)/i); if (m) blocks.push({ type:'pressure', amount:parseFloat(m[1])||0 });
        } else if (/^scale\s+/i.test(ln)){
          const m = ln.match(/^scale\s+(\S+)\s+([0-9.]+)/i); if (m) blocks.push({ type:'scale', key:m[1], factor:parseFloat(m[2])||1 });
        } else if (/^absorb\s+/i.test(ln)){
          const m = ln.match(/^absorb\s+(\S+)\s+([0-9.]+)/i); if (m) blocks.push({ type:'absorb', key:m[1], rate:parseFloat(m[2])||0 });
        }
      }
      return blocks;
    }
    function openVisualEditor(item, onSaved){
      const overlay = document.createElement('div'); overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background=(state.ui.theme==='light'?'rgba(255,255,255,0.98)':'rgba(10,12,20,0.98)'); overlay.style.zIndex='10000'; overlay.style.display='flex'; overlay.style.flexDirection='column';
      const bar = document.createElement('div'); bar.className='title-bar'; bar.style.display='flex'; bar.style.justifyContent='space-between'; bar.style.alignItems='center'; bar.style.padding='8px 12px';
      const title = document.createElement('div'); title.textContent = `Visual Editor: ${item.name||item.id}`; title.style.fontWeight='600';
      const right = document.createElement('div'); right.style.display='flex'; right.style.gap='8px';
      const btnSave = document.createElement('button'); btnSave.className='tool'; btnSave.textContent='Save';
      const btnClose = document.createElement('button'); btnClose.className='tool'; btnClose.textContent='Close'; btnClose.onclick=()=>overlay.remove();
      right.appendChild(btnSave); right.appendChild(btnClose); bar.appendChild(title); bar.appendChild(right); overlay.appendChild(bar);
  const body = document.createElement('div'); body.style.display='grid'; body.style.gridTemplateColumns='260px 1fr 300px'; body.style.gap='8px'; body.style.padding='8px 12px'; body.style.flex='1';
      const palette = document.createElement('div'); palette.className='card'; palette.style.padding='10px';
      palette.innerHTML = `<div style="font-weight:600;margin-bottom:6px;">Blocks</div>`;
      const btnEmit = document.createElement('button'); btnEmit.className='tool'; btnEmit.textContent='Emit'; btnEmit.style.display='block'; btnEmit.style.margin='4px 0';
  const btnConvert = document.createElement('button'); btnConvert.className='tool'; btnConvert.textContent='Convert'; btnConvert.style.display='block'; btnConvert.style.margin='4px 0';
  const btnPressure = document.createElement('button'); btnPressure.className='tool'; btnPressure.textContent='Pressure'; btnPressure.style.display='block'; btnPressure.style.margin='4px 0';
  const btnScale = document.createElement('button'); btnScale.className='tool'; btnScale.textContent='Scale'; btnScale.style.display='block'; btnScale.style.margin='4px 0';
      const btnAbsorb = document.createElement('button'); btnAbsorb.className='tool'; btnAbsorb.textContent='Absorb'; btnAbsorb.style.display='block'; btnAbsorb.style.margin='4px 0';
  palette.appendChild(btnEmit); palette.appendChild(btnConvert); palette.appendChild(btnPressure); palette.appendChild(btnScale); palette.appendChild(btnAbsorb);
      // Custom blocks (from current workshop)
      if (Array.isArray(state.mods.workshop.blocks) && state.mods.workshop.blocks.length){
        const sep = document.createElement('div'); sep.className='muted'; sep.textContent='Custom'; sep.style.margin='6px 0 2px'; palette.appendChild(sep);
        const seen = new Set();
        state.mods.workshop.blocks.forEach((blk, idx)=>{
          seen.add(blk.id);
          const b = document.createElement('button'); b.className='tool'; b.textContent=blk.name||blk.id; b.style.display='block'; b.style.margin='4px 0';
          if (blk.color) b.style.borderColor = blk.color;
          b.onclick=()=>{
            const data = { type: 'custom:'+ (blk.id||('blk'+idx)) };
            // Seed meaningful defaults for common param names
            (blk.params||[]).forEach((p)=>{
              if (p==='chem') data[p] = 'A';
              else if (p==='from') data[p] = 'A';
              else if (p==='to') data[p] = 'B';
              else if (p==='key') data[p] = 'nutrient';
              else if (p==='amount') data[p] = 0.05;
              else if (p==='rate') data[p] = 0.4;
              else if (p==='factor') data[p] = 1.0;
              else data[p] = '';
            });
            blocks.push(data); render();
          };
          palette.appendChild(b);
        });
        // Also surface library blocks (presets) not already present
        const lib = (state.mods.presets && Array.isArray(state.mods.presets.blocks)) ? state.mods.presets.blocks : [];
        if (lib.length){
          const sep2 = document.createElement('div'); sep2.className='muted'; sep2.textContent='Library'; sep2.style.margin='8px 0 2px'; palette.appendChild(sep2);
          lib.forEach((blk, idx)=>{
            if (seen.has(blk.id)) return;
            const b = document.createElement('button'); b.className='tool'; b.textContent=blk.name||blk.id; b.style.display='block'; b.style.margin='4px 0';
            if (blk.color) b.style.borderColor = blk.color;
            b.onclick=()=>{
              const data = { type: 'custom:'+ (blk.id||('blkL'+idx)) };
              (blk.params||[]).forEach((p)=>{
                if (p==='chem') data[p] = 'A';
                else if (p==='from') data[p] = 'A';
                else if (p==='to') data[p] = 'B';
                else if (p==='key') data[p] = 'nutrient';
                else if (p==='amount') data[p] = 0.05;
                else if (p==='rate') data[p] = 0.4;
                else if (p==='factor') data[p] = 1.0;
                else data[p] = '';
              });
              blocks.push(data); render();
            };
            palette.appendChild(b);
          });
        }
      }
      const work = document.createElement('div'); work.className='card'; work.style.padding='10px'; work.style.overflow='auto';
      const note = document.createElement('div'); note.className='muted'; note.textContent='Sequence runs top-to-bottom.'; note.style.marginBottom='6px'; work.appendChild(note);
  const list = document.createElement('div'); list.style.display='flex'; list.style.flexDirection='column'; list.style.gap='6px'; work.appendChild(list);
  // Mini process editor (Step-by-step, editable)
  const narr = document.createElement('div'); narr.className='card'; narr.style.padding='10px'; narr.style.overflow='auto';
  const narrTitle = document.createElement('div'); narrTitle.textContent='Mini process'; narrTitle.style.fontWeight='600'; narrTitle.style.marginBottom='6px'; narr.appendChild(narrTitle);
  const narrList = document.createElement('div'); narrList.style.display='flex'; narrList.style.flexDirection='column'; narrList.style.gap='6px'; narr.appendChild(narrList);
  const narrNote = document.createElement('div'); narrNote.className='muted'; narrNote.style.marginTop='6px'; narrNote.textContent='Edit steps precisely; disabled steps won’t be included.'; narr.appendChild(narrNote);

  body.appendChild(palette); body.appendChild(work); body.appendChild(narr); overlay.appendChild(body);
      document.body.appendChild(overlay);

      let blocks = Array.isArray(item.blocks) && item.blocks.length ? JSON.parse(JSON.stringify(item.blocks)) : parseDSLToBlocks(item.dsl||'');
      function chemSelect(value){
        const sel = document.createElement('select'); sel.style.minWidth='90px';
        for (const c of state.chemicals){ const opt=document.createElement('option'); opt.value=c.id; opt.textContent=c.id; if (c.id===value) opt.selected=true; sel.appendChild(opt);} return sel;
      }
      function renderNarrative(){
        narrList.innerHTML='';
        blocks.forEach((b, i)=>{
          const row = document.createElement('div'); row.className='card'; row.style.padding='6px 8px';
          const head = document.createElement('div'); head.className='row'; head.style.justifyContent='space-between';
          const left = document.createElement('div'); left.style.display='flex'; left.style.gap='8px'; left.style.alignItems='center';
          const en = document.createElement('input'); en.type='checkbox'; en.checked = (b.enabled!==false); en.onchange=()=>{ b.enabled = !!en.checked; };
          const label = document.createElement('div'); label.style.fontWeight='600';
          if (b.type && b.type.startsWith('custom:')){
            const id=b.type.slice(7); const def=(state.mods.workshop.blocks||[]).find(x=>x.id===id) || (state.mods.presets.blocks||[]).find(x=>x.id===id);
            label.textContent = (def && def.name) ? def.name : b.type;
          } else {
            label.textContent = b.type;
          }
          left.appendChild(en); left.appendChild(label); head.appendChild(left);
          const controls = document.createElement('div'); controls.style.display='flex'; controls.style.gap='6px';
          const up = document.createElement('button'); up.className='secondary'; up.textContent='↑'; up.onclick=()=>{ if (i>0){ const t=blocks[i-1]; blocks[i-1]=blocks[i]; blocks[i]=t; renderNarrative(); render(); } };
          const down = document.createElement('button'); down.className='secondary'; down.textContent='↓'; down.onclick=()=>{ if (i<blocks.length-1){ const t=blocks[i+1]; blocks[i+1]=blocks[i]; blocks[i]=t; renderNarrative(); render(); } };
          controls.appendChild(up); controls.appendChild(down); head.appendChild(controls);
          row.appendChild(head);
          // Inline param editors for each block type
          const ed = document.createElement('div'); ed.style.display='flex'; ed.style.gap='6px'; ed.style.marginTop='6px'; ed.style.alignItems='center';
          if (b.type==='emit'){
            ed.append('Chem'); const ch=chemSelect(b.chem||'A'); ch.onchange=(e)=>{ b.chem=e.target.value; }; ed.appendChild(ch);
            ed.append('Amount'); const v=document.createElement('input'); v.type='number'; v.step='0.01'; v.min='0'; v.value=(b.amount??0.05); v.onchange=(e)=>{ b.amount=parseFloat(e.target.value)||0; }; ed.appendChild(v);
          } else if (b.type==='convert'){
            ed.append('From'); const fr=chemSelect(b.from||'A'); fr.onchange=(e)=>{ b.from=e.target.value; }; ed.appendChild(fr);
            ed.append('To'); const to=chemSelect(b.to||'B'); to.onchange=(e)=>{ b.to=e.target.value; }; ed.appendChild(to);
            ed.append('Rate'); const r=document.createElement('input'); r.type='number'; r.step='0.05'; r.min='0'; r.max='1'; r.value=(b.rate??0.4); r.onchange=(e)=>{ b.rate=parseFloat(e.target.value)||0; }; ed.appendChild(r);
          } else if (b.type==='pressure'){
            ed.append('Amount'); const v=document.createElement('input'); v.type='number'; v.step='0.05'; v.min='0'; v.value=(b.amount??0.6); v.onchange=(e)=>{ b.amount=parseFloat(e.target.value)||0; }; ed.appendChild(v);
          } else if (b.type==='scale'){
            ed.append('Key'); const k=document.createElement('input'); k.placeholder='chem id or tag'; k.value=(b.key||'nutrient'); k.onchange=(e)=>{ b.key=e.target.value; }; ed.appendChild(k);
            ed.append('Factor'); const f=document.createElement('input'); f.type='number'; f.step='0.05'; f.value=(b.factor??1); f.onchange=(e)=>{ b.factor=parseFloat(e.target.value)||1; }; ed.appendChild(f);
          } else if (b.type==='absorb'){
            ed.append('Key'); const k=document.createElement('input'); k.placeholder='chem id or tag'; k.value=(b.key||'toxin'); k.onchange=(e)=>{ b.key=e.target.value; }; ed.appendChild(k);
            ed.append('Rate'); const r=document.createElement('input'); r.type='number'; r.step='0.05'; r.min='0'; r.max='1'; r.value=(b.rate??0.4); r.onchange=(e)=>{ b.rate=parseFloat(e.target.value)||0; }; ed.appendChild(r);
          } else if (b.type && b.type.startsWith('custom:')){
            const id = b.type.slice(7);
            const def = (state.mods.workshop.blocks||[]).find(x=>x.id===id) || (state.mods.presets.blocks||[]).find(x=>x.id===id);
            if (def){
              (def.params||[]).forEach((p)=>{
                const label = document.createElement('span'); label.textContent=p; ed.appendChild(label);
                if (/^amount|rate|factor$/i.test(p)){
                  const inp=document.createElement('input'); inp.type='number'; inp.step='0.05'; inp.value=(b[p]??0); inp.onchange=(e)=>{ b[p]=parseFloat(e.target.value)||0; }; ed.appendChild(inp);
                } else if (/^chem$/i.test(p)){
                  const ch=chemSelect(b[p]||'A'); ch.onchange=(e)=>{ b[p]=e.target.value; }; ed.appendChild(ch);
                } else {
                  const inp=document.createElement('input'); inp.value=(b[p]??''); inp.onchange=(e)=>{ b[p]=e.target.value; }; ed.appendChild(inp);
                }
              });
            }
          }
          row.appendChild(ed);
          narrList.appendChild(row);
        });
      }
      function render(){
        list.innerHTML='';
        blocks.forEach((b,i)=>{
          const row = document.createElement('div'); row.className='card'; row.style.padding='8px';
          const head = document.createElement('div'); head.className='row'; head.style.justifyContent='space-between';
          const label = document.createElement('div');
          let labelText = b.type;
          if (b.type==='emit') labelText='Emit'; else if (b.type==='convert') labelText='Convert'; else if (b.type==='pressure') labelText='Pressure'; else if (b.type==='scale') labelText='Scale'; else if (b.type==='absorb') labelText='Absorb';
          else if (b.type && b.type.startsWith('custom:')){
            const id = b.type.slice(7);
            const def = (state.mods.workshop.blocks||[]).find(x=>x.id===id) || (state.mods.presets.blocks||[]).find(x=>x.id===id);
            if (def) labelText = def.name || ('custom:'+id);
          }
          label.textContent = labelText;
          label.style.fontWeight='600';
          const controls = document.createElement('div'); controls.style.display='flex'; controls.style.gap='6px';
          const up = document.createElement('button'); up.className='secondary'; up.textContent='↑'; up.onclick=()=>{ if (i>0){ const t=blocks[i-1]; blocks[i-1]=blocks[i]; blocks[i]=t; render(); renderNarrative(); } };
          const down = document.createElement('button'); down.className='secondary'; down.textContent='↓'; down.onclick=()=>{ if (i<blocks.length-1){ const t=blocks[i+1]; blocks[i+1]=blocks[i]; blocks[i]=t; render(); renderNarrative(); } };
          const del = document.createElement('button'); del.className='secondary'; del.textContent='✕'; del.onclick=()=>{ blocks.splice(i,1); render(); renderNarrative(); };
          controls.appendChild(up); controls.appendChild(down); controls.appendChild(del);
          head.appendChild(label); head.appendChild(controls); row.appendChild(head);
          // editor
          const editor = document.createElement('div'); editor.style.marginTop='6px'; editor.style.display='flex'; editor.style.gap='8px'; editor.style.alignItems='center';
          if (b.type==='emit'){
            editor.append('Chem'); const ch=chemSelect(b.chem||'A'); ch.onchange=(e)=>{ b.chem=e.target.value; renderNarrative(); }; editor.appendChild(ch);
            editor.append('Amount'); const amt=document.createElement('input'); amt.type='number'; amt.step='0.01'; amt.min='0'; amt.value=(b.amount??0.05); amt.onchange=(e)=>{ b.amount=parseFloat(e.target.value)||0; renderNarrative(); }; editor.appendChild(amt);
          } else if (b.type==='convert'){
            editor.append('From'); const fr=chemSelect(b.from||'A'); fr.onchange=(e)=>{ b.from=e.target.value; renderNarrative(); }; editor.appendChild(fr);
            editor.append('To'); const to=chemSelect(b.to||'B'); to.onchange=(e)=>{ b.to=e.target.value; renderNarrative(); }; editor.appendChild(to);
            editor.append('Rate'); const rate=document.createElement('input'); rate.type='number'; rate.step='0.05'; rate.min='0'; rate.max='1'; rate.value=(b.rate??0.4); rate.onchange=(e)=>{ b.rate=parseFloat(e.target.value)||0; renderNarrative(); }; editor.appendChild(rate);
          } else if (b.type==='pressure'){
            editor.append('Amount'); const amt=document.createElement('input'); amt.type='number'; amt.step='0.05'; amt.min='0'; amt.value=(b.amount??0.6); amt.onchange=(e)=>{ b.amount=parseFloat(e.target.value)||0; renderNarrative(); }; editor.appendChild(amt);
          } else if (b.type==='scale'){
            editor.append('Key'); const key=document.createElement('input'); key.placeholder='chem id or tag'; key.value=(b.key||'nutrient'); key.onchange=(e)=>{ b.key=e.target.value; renderNarrative(); }; editor.appendChild(key);
            editor.append('Factor'); const fac=document.createElement('input'); fac.type='number'; fac.step='0.05'; fac.value=(b.factor??1); fac.onchange=(e)=>{ b.factor=parseFloat(e.target.value)||1; renderNarrative(); }; editor.appendChild(fac);
          } else if (b.type==='absorb'){
            editor.append('Key'); const key=document.createElement('input'); key.placeholder='chem id or tag'; key.value=(b.key||'toxin'); key.onchange=(e)=>{ b.key=e.target.value; renderNarrative(); }; editor.appendChild(key);
            editor.append('Rate'); const rate=document.createElement('input'); rate.type='number'; rate.step='0.05'; rate.min='0'; rate.max='1'; rate.value=(b.rate??0.4); rate.onchange=(e)=>{ b.rate=parseFloat(e.target.value)||0; renderNarrative(); }; editor.appendChild(rate);
          } else if (b.type && b.type.startsWith('custom:')){
            const id = b.type.slice(7);
            const def = (state.mods.workshop.blocks||[]).find(x=>x.id===id) || (state.mods.presets.blocks||[]).find(x=>x.id===id);
            if (def){
              (def.params||[]).forEach((p)=>{
                const label = document.createElement('span'); label.textContent=p; editor.appendChild(label);
                if (/^amount|rate|factor$/i.test(p)){
                  const inp=document.createElement('input'); inp.type='number'; inp.step='0.05'; inp.value=(b[p]??0); inp.onchange=(e)=>{ b[p]=parseFloat(e.target.value)||0; renderNarrative(); }; editor.appendChild(inp);
                } else if (/^chem$/i.test(p)){
                  const ch=chemSelect(b[p]||'A'); ch.onchange=(e)=>{ b[p]=e.target.value; renderNarrative(); }; editor.appendChild(ch);
                } else {
                  const inp=document.createElement('input'); inp.value=(b[p]??''); inp.onchange=(e)=>{ b[p]=e.target.value; renderNarrative(); }; editor.appendChild(inp);
                }
              });
            }
          }
          row.appendChild(editor);
          list.appendChild(row);
        });
        renderNarrative();
      }
      btnEmit.onclick=()=>{ blocks.push({ type:'emit', chem:'A', amount:0.05 }); render(); };
      btnConvert.onclick=()=>{ blocks.push({ type:'convert', from:'A', to:'B', rate:0.4 }); render(); };
      btnPressure.onclick=()=>{ blocks.push({ type:'pressure', amount:0.6 }); render(); };
      btnScale.onclick=()=>{ blocks.push({ type:'scale', key:'nutrient', factor:1.0 }); render(); };
      btnAbsorb.onclick=()=>{ blocks.push({ type:'absorb', key:'toxin', rate:0.4 }); render(); };
      render();

      btnSave.onclick=()=>{
        item.blocks = blocks;
        item.dsl = blocksToDSL(blocks);
        if (typeof onSaved==='function') onSaved();
        markDirty();
        overlay.remove();
      };
    }
    function editScenarios(){
      panel.innerHTML='';
      const list = document.createElement('div'); panel.appendChild(list);
      function rowUI(item, idx){
        const r = html(`<div class="card" style="padding:8px;margin:6px 0;">
          <div class="row" style="justify-content:space-between;">
            <div class="kv"><span>${item.name||'Scenario'}</span><span class="badge">${item.id||'id'}</span></div>
            <div class="row" style="gap:6px;align-items:center;">
              <button class="secondary vs">Visual Scripter</button>
              <button class="secondary sd">Designer</button>
              <button class="secondary del">Delete</button>
            </div>
          </div>
          <div class="prop"><label>ID</label><input class="id" value="${item.id||''}"></div>
          <div class="prop"><label>Name</label><input class="name" value="${item.name||''}"></div>
          <div class="prop"><label>Seed Data (JSON)</label><textarea class="data" rows="3" placeholder="{ &quot;speed&quot;: 1 }">${JSON.stringify(item.data||{}, null, 2)}</textarea></div>
          <div class="prop"><label>Script</label><textarea class="script" rows="10" placeholder="onStart() { /* build world */ }\nonStep() { /* tick */ }\nonDraw(api, ctx) { /* custom drawing */ }\nonHud(api) { return 'status'; }">${item.script||''}</textarea><div class="muted">Hooks: onStart(), onStep(), onDraw(api, ctx), onHud(api). Use api.addOrgan(), api.addConnector(), api.setBubble(), etc.</div></div>
        </div>`);
        r.querySelector('.id').onchange=(e)=>{ item.id=(e.target.value||'').trim(); };
        r.querySelector('.name').onchange=(e)=>{ item.name=e.target.value; };
        r.querySelector('.script').onchange=(e)=>{ item.script=e.target.value; };
        r.querySelector('.data').onchange=(e)=>{ try{ item.data = JSON.parse(e.target.value||'{}'); }catch{ alert('Invalid JSON'); } };
        r.querySelector('.del').onclick=()=>{ W.scenarios.splice(idx,1); render(); };
  r.querySelector('.vs').onclick=()=>{ openScenarioScripter(item, ()=>{ r.querySelector('.script').value = item.script||''; r.querySelector('.data').value = JSON.stringify(item.data||{}, null, 2); }); };
  r.querySelector('.sd').onclick=()=>{ openScenarioDesigner(item, ()=>{ r.querySelector('.data').value = JSON.stringify(item.data||{}, null, 2); r.querySelector('.script').value = item.script||''; r.querySelector('.name').value=item.name||''; r.querySelector('.id').value=item.id||''; }); };
        return r;
      }
      function render(){ list.innerHTML=''; W.scenarios.forEach((s,i)=> list.appendChild(rowUI(s,i))); }
      const add = document.createElement('button'); add.className='tool'; add.textContent='+ Add scenario'; add.onclick=()=>{ W.scenarios.push({ id:'my-scn', name:'My Scenario', script:'' }); render(); };
      panel.appendChild(add);
      render();
    }
    // Structured Scenario Designer with Random Generation
    function openScenarioDesigner(item, onSaved){
      const overlay=document.createElement('div'); overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background=(state.ui.theme==='light'?'rgba(255,255,255,0.97)':'rgba(12,14,22,0.97)'); overlay.style.zIndex='10000'; overlay.style.display='flex'; overlay.style.flexDirection='column';
      const bar=document.createElement('div'); bar.className='title-bar'; bar.style.display='flex'; bar.style.justifyContent='space-between'; bar.style.alignItems='center'; bar.style.padding='8px 12px';
      const title=document.createElement('div'); title.textContent=`Scenario Designer: ${item.name||item.id}`; title.style.fontWeight='600';
      const right=document.createElement('div'); right.style.display='flex'; right.style.gap='8px';
      const btnRand=document.createElement('button'); btnRand.className='tool'; btnRand.textContent='Random';
      const btnCompile=document.createElement('button'); btnCompile.className='tool'; btnCompile.textContent='Compile';
      const btnPlay=document.createElement('button'); btnPlay.className='tool'; btnPlay.textContent='Play';
      const btnSave=document.createElement('button'); btnSave.className='tool'; btnSave.textContent='Save';
      const btnClose=document.createElement('button'); btnClose.className='tool'; btnClose.textContent='Close';
      right.appendChild(btnRand); right.appendChild(btnCompile); right.appendChild(btnPlay); right.appendChild(btnSave); right.appendChild(btnClose); bar.appendChild(title); bar.appendChild(right); overlay.appendChild(bar);
      const body=document.createElement('div'); body.style.display='grid'; body.style.gridTemplateColumns='300px 1fr 320px'; body.style.gap='10px'; body.style.padding='10px'; body.style.flex='1'; overlay.appendChild(body);
      const colL=document.createElement('div'); colL.className='card'; colL.style.padding='10px'; colL.style.overflow='auto';
      const colM=document.createElement('div'); colM.className='card'; colM.style.padding='10px'; colM.style.overflow='auto';
      const colR=document.createElement('div'); colR.className='card'; colR.style.padding='10px'; colR.style.overflow='auto';
      body.appendChild(colL); body.appendChild(colM); body.appendChild(colR);
      // Initialize structure with extended fields
      item.structured = item.structured || { meta:{ id:item.id||('scn_'+Math.random().toString(36).slice(2,6)), name:item.name||'Scenario', description:'', difficulty:'normal', seed: Math.random().toString(36).slice(2,10) }, start:{ organs:[], chemicals:[], layout:'line', chemMode:'inject' }, goals:[], fails:[], options:{ locked:true, mutations:true, autoCompile:true } };
      const S=item.structured;
      function r(min,max){ return min + Math.random()*(max-min); }
      function ri(a,b){ return Math.floor(r(a,b+1)); }
      const organTypes = ORGAN_TYPES.filter(o=>!o.scenarioOnly).map(o=>o.id);
      const chemIds=(state.chemicals||[]).map(c=>c.id);
      function randomGoal(){ const kinds=['survive','maintainChem','produceChem','produceTotal','organCount','tempInRange']; const k=kinds[ri(0,kinds.length-1)]; if (k==='survive') return { type:'survive', ticks:ri(800,2000) }; if (k==='maintainChem') return { type:'maintainChem', chem:chemIds[ri(0,chemIds.length-1)]||'A', min:r(0.05,0.3).toFixed(2), duration:ri(200,600) }; if (k==='produceChem') return { type:'produceChem', chem:chemIds[ri(0,chemIds.length-1)]||'A', amount:r(5,20).toFixed(1) }; if (k==='produceTotal') return { type:'produceTotal', chem:chemIds[ri(0,chemIds.length-1)]||'A', amount:r(10,40).toFixed(1) }; if (k==='organCount') return { type:'organCount', count:ri(4,9) }; if (k==='tempInRange') return { type:'tempInRange', minT:r(15,25).toFixed(1), maxT:r(26,40).toFixed(1), duration:ri(200,600) }; return { type:'survive', ticks:1000 }; }
      function randomFail(){ const kinds=['chemBelow','chemAbove','organLost','tempOut','timeLimit']; const k=kinds[ri(0,kinds.length-1)]; if (k==='chemBelow') return { type:'chemBelow', chem:chemIds[ri(0,chemIds.length-1)]||'A', min:r(0.01,0.08).toFixed(2), grace:ri(120,400) }; if (k==='chemAbove') return { type:'chemAbove', chem:chemIds[ri(0,chemIds.length-1)]||'A', max:r(0.4,0.8).toFixed(2), grace:ri(120,400) }; if (k==='organLost') return { type:'organLost', min:ri(2,4) }; if (k==='tempOut') return { type:'tempOut', minT:r(10,18).toFixed(1), maxT:r(45,60).toFixed(1), grace:ri(120,400) }; if (k==='timeLimit') return { type:'timeLimit', limit:ri(1500,3000) }; return { type:'chemBelow', chem:chemIds[ri(0,chemIds.length-1)]||'A', min:0.05, grace:200 }; }
      function doRandomize(){ S.meta.name='Scenario '+Math.random().toString(36).slice(2,5); S.meta.description='Auto generated'; S.meta.difficulty=['easy','normal','hard'][ri(0,2)]; S.meta.seed=Math.random().toString(36).slice(2,10); S.start.layout=['line','ring','grid','cluster'][ri(0,3)]; S.start.organs=[]; const oc=ri(3,7); for(let i=0;i<oc;i++){ S.start.organs.push({ type:organTypes[ri(0,organTypes.length-1)]||'isolator', count:1 }); } S.start.chemMode=Math.random()<0.3?'bubble':'inject'; S.start.chemicals=[]; const cc=Math.min(chemIds.length, ri(1,5)); [...chemIds].sort(()=>0.5-Math.random()).slice(0,cc).forEach(c=>S.start.chemicals.push({ id:c, amount:r(5,25).toFixed(1) })); S.goals=[]; const gc=ri(1,4); for(let i=0;i<gc;i++) S.goals.push(randomGoal()); S.fails=[]; const fc=ri(0,2); for(let i=0;i<fc;i++) S.fails.push(randomFail()); renderAll(); }
  function renderMeta(){ colL.innerHTML='<div style="font-weight:600;margin-bottom:6px;">Metadata</div>'; const m=S.meta; const name=html('<div class="prop"><label>Name</label><input style="width:100%"></div>'); const nm=name.querySelector('input'); nm.value=m.name; nm.oninput=e=>{ m.name=e.target.value; }; colL.appendChild(name); const id=html('<div class="prop"><label>ID</label><input style="width:100%"></div>'); const idI=id.querySelector('input'); idI.value=m.id; idI.oninput=e=>{ m.id=e.target.value; }; colL.appendChild(id); const desc=html('<div class="prop"><label>Description</label><textarea style="width:100%;height:60px;"></textarea></div>'); const dT=desc.querySelector('textarea'); dT.value=m.description||''; dT.oninput=e=>{ m.description=e.target.value; }; colL.appendChild(desc); const diff=html('<div class="prop"><label>Difficulty</label><select style="width:100%"><option>easy</option><option>normal</option><option>hard</option></select></div>'); const ds=diff.querySelector('select'); ds.value=m.difficulty||'normal'; ds.onchange=e=>{ m.difficulty=e.target.value; }; colL.appendChild(diff); const seed=html('<div class="prop"><label>Seed</label><input style="width:100%"></div>'); const sdI=seed.querySelector('input'); sdI.value=m.seed; sdI.onchange=e=>{ m.seed=e.target.value; }; colL.appendChild(seed); const opts=html('<div style="font-weight:600;margin:10px 0 4px;">Options</div>'); colL.appendChild(opts); const lock=html('<div class="prop"><label><input type="checkbox" class="lk"> Locked mode</label></div>'); const lk=lock.querySelector('.lk'); lk.checked=!!S.options.locked; lk.onchange=e=>{ S.options.locked=!!e.target.checked; }; colL.appendChild(lock); const mut=html('<div class="prop"><label><input type="checkbox" class="mt"> Allow mutations</label></div>'); const mt=mut.querySelector('.mt'); mt.checked=!!S.options.mutations; mt.onchange=e=>{ S.options.mutations=!!e.target.checked; }; colL.appendChild(mut); const ac=html('<div class="prop"><label><input type="checkbox" class="ac"> Auto-compile on Save</label></div>'); const acb=ac.querySelector('.ac'); acb.checked=!!S.options.autoCompile; acb.onchange=e=>{ S.options.autoCompile=!!e.target.checked; }; colL.appendChild(ac); const layout=html('<div class="prop"><label>Layout</label><select style="width:100%"><option>line</option><option>ring</option><option>grid</option><option>cluster</option></select></div>'); const ly=layout.querySelector('select'); ly.value=S.start.layout||'line'; ly.onchange=e=>{ S.start.layout=e.target.value; }; colL.appendChild(layout); const chemMode=html('<div class="prop"><label>Chem Mode</label><select style="width:100%"><option value="inject">inject</option><option value="bubble">bubble</option></select></div>'); const cm=chemMode.querySelector('select'); cm.value=S.start.chemMode||'inject'; cm.onchange=e=>{ S.start.chemMode=e.target.value; }; colL.appendChild(chemMode); const preset=html('<div class="prop"><label>Preset</label><select style="width:100%"><option value="">(none)</option><option value="tree">Tree Growth</option><option value="dna">DNA Replication</option><option value="dunehopper">Dunehopper Rodent</option><option value="wild">Wild Dish</option><option value="evolution">Evolution</option></select><div class="muted" style="margin-top:4px;font-size:11px;line-height:1.2;">Preset injects built-in scenario script; structured compile skipped.</div></div>'); const pr=preset.querySelector('select'); pr.value=m.preset||''; pr.onchange=e=>{ applyPreset(e.target.value); }; colL.appendChild(preset); function applyPreset(val){ m.preset=val||''; if(!val){ return; } const scripts={ tree:`onStart(){ startTreeScenario(); } onStep(){} onHud(api){ return 'Tree preset'; }`, dna:`onStart(){ startDNAScenario(); } onStep(){} onHud(api){ return 'DNA preset'; }`, dunehopper:`onStart(){ startDunehopperScenario(); } onStep(){} onHud(api){ return 'Rodent preset'; }`, wild:`onStart(){ startWildMode(); } onStep(){} onHud(api){ return 'Wild preset'; }`, evolution:`onStart(){ startEvolutionMode(); } onStep(){} onHud(api){ return 'Evolution preset'; }` }; item.script = scripts[val] || item.script; if(val){ S.start.organs=[]; S.start.chemicals=[]; S.goals=[]; S.fails=[]; } renderMeta(); } }
      function renderStart(){ colM.innerHTML='<div style="font-weight:600;margin-bottom:6px;">Starting State</div>'; const organs=html('<div class="prop"><label>Organs</label><div class="list"></div><button class="secondary add" style="margin-top:4px;">+ organ</button></div>'); const lst=organs.querySelector('.list'); S.start.organs.forEach((o,i)=>{ const row=html('<div style="display:flex;gap:4px;margin:2px 0;"> <select class="t"></select><input type="number" class="c" min="1" style="width:60px;"> <button class="secondary del">x</button></div>'); const sel=row.querySelector('.t'); organTypes.forEach(t=>{ const opt=document.createElement('option'); opt.value=t; opt.textContent=t; if (t===o.type) opt.selected=true; sel.appendChild(opt); }); sel.onchange=e=>{ o.type=e.target.value; }; const ct=row.querySelector('.c'); ct.value=o.count||1; ct.onchange=e=>{ o.count=parseInt(e.target.value)||1; }; row.querySelector('.del').onclick=()=>{ S.start.organs.splice(i,1); renderStart(); }; lst.appendChild(row); }); organs.querySelector('.add').onclick=()=>{ S.start.organs.push({ type: organTypes[0]||'isolator', count:1 }); renderStart(); }; colM.appendChild(organs); const chems=html('<div class="prop"><label>Chemicals</label><div class="list"></div><button class="secondary addC" style="margin-top:4px;">+ chemical</button></div>'); const cl=chems.querySelector('.list'); S.start.chemicals.forEach((c,i)=>{ const row=html('<div style="display:flex;gap:4px;margin:2px 0;"> <select class="id"></select><input type="number" step="0.1" class="amt" style="width:70px;"> <button class="secondary del">x</button></div>'); const sel=row.querySelector('.id'); chemIds.forEach(id=>{ const opt=document.createElement('option'); opt.value=id; opt.textContent=id; if (id===c.id) opt.selected=true; sel.appendChild(opt); }); sel.onchange=e=>{ c.id=e.target.value; }; const amt=row.querySelector('.amt'); amt.value=c.amount||0; amt.onchange=e=>{ c.amount=parseFloat(e.target.value)||0; }; row.querySelector('.del').onclick=()=>{ S.start.chemicals.splice(i,1); renderStart(); }; cl.appendChild(row); }); chems.querySelector('.addC').onclick=()=>{ S.start.chemicals.push({ id: chemIds[0]||'A', amount:10 }); renderStart(); }; colM.appendChild(chems); }
      function goalCard(g,i){ const card=html(`<div class="card" style="padding:6px;margin:4px 0;"> <div style="font-weight:600;">Goal ${i+1}: ${g.type}</div> </div>`); if (g.type==='survive'){ const r=html('<div class="prop"><label>Ticks</label><input type="number" class="ticks"></div>'); const tv=r.querySelector('.ticks'); tv.value=g.ticks||1000; tv.onchange=e=>{ g.ticks=parseInt(e.target.value)||100; }; card.appendChild(r); } else if (g.type==='maintainChem'){ const r=html('<div class="prop"><label>Chem</label><input class="chem" style="width:70px;"> <label style="margin-left:6px;">Min</label><input type="number" step="0.01" class="min" style="width:70px;"> <label style="margin-left:6px;">Duration</label><input type="number" class="dur" style="width:70px;"></div>'); r.querySelector('.chem').value=g.chem||'A'; r.querySelector('.chem').onchange=e=>{ g.chem=e.target.value; }; r.querySelector('.min').value=g.min||0.1; r.querySelector('.min').onchange=e=>{ g.min=parseFloat(e.target.value)||0; }; r.querySelector('.dur').value=g.duration||300; r.querySelector('.dur').onchange=e=>{ g.duration=parseInt(e.target.value)||60; }; card.appendChild(r); } else if (g.type==='produceChem' || g.type==='produceTotal'){ const r=html('<div class="prop"><label>Chem</label><input class="chem" style="width:70px;"> <label style="margin-left:6px;">Amount</label><input type="number" step="0.1" class="amt" style="width:70px;"></div>'); r.querySelector('.chem').value=g.chem||'A'; r.querySelector('.chem').onchange=e=>{ g.chem=e.target.value; }; r.querySelector('.amt').value=g.amount||10; r.querySelector('.amt').onchange=e=>{ g.amount=parseFloat(e.target.value)||1; }; card.appendChild(r); } else if (g.type==='organCount'){ const r=html('<div class="prop"><label>Count</label><input type="number" class="cnt" style="width:80px;"></div>'); const ct=r.querySelector('.cnt'); ct.value=g.count||5; ct.onchange=e=>{ g.count=parseInt(e.target.value)||1; }; card.appendChild(r); } else if (g.type==='tempInRange'){ const r=html('<div class="prop"><label>MinT</label><input type="number" step="0.1" class="minT" style="width:70px;"> <label style="margin-left:6px;">MaxT</label><input type="number" step="0.1" class="maxT" style="width:70px;"> <label style="margin-left:6px;">Duration</label><input type="number" class="dur" style="width:70px;"></div>'); r.querySelector('.minT').value=g.minT||15; r.querySelector('.minT').onchange=e=>{ g.minT=parseFloat(e.target.value)||0; }; r.querySelector('.maxT').value=g.maxT||40; r.querySelector('.maxT').onchange=e=>{ g.maxT=parseFloat(e.target.value)||0; }; r.querySelector('.dur').value=g.duration||300; r.querySelector('.dur').onchange=e=>{ g.duration=parseInt(e.target.value)||60; }; card.appendChild(r); } const del=document.createElement('button'); del.className='secondary'; del.textContent='Delete'; del.onclick=()=>{ S.goals.splice(i,1); renderGoals(); }; card.appendChild(del); return card; }
      function failCard(f,i){ const card=html(`<div class="card" style="padding:6px;margin:4px 0;"> <div style="font-weight:600;">Fail ${i+1}: ${f.type}</div> </div>`); if (f.type==='chemBelow' || f.type==='chemAbove'){ const r=html('<div class="prop"><label>Chem</label><input class="chem" style="width:70px;"> <label style="margin-left:6px;">'+(f.type==='chemBelow'?'Min':'Max')+'</label><input type="number" step="0.01" class="mv" style="width:70px;"> <label style="margin-left:6px;">Grace</label><input type="number" class="gr" style="width:70px;"></div>'); r.querySelector('.chem').value=f.chem||'A'; r.querySelector('.chem').onchange=e=>{ f.chem=e.target.value; }; r.querySelector('.mv').value=(f.min||f.max||0.05); r.querySelector('.mv').onchange=e=>{ if (f.type==='chemBelow') f.min=parseFloat(e.target.value)||0; else f.max=parseFloat(e.target.value)||0; }; r.querySelector('.gr').value=f.grace||200; r.querySelector('.gr').onchange=e=>{ f.grace=parseInt(e.target.value)||60; }; card.appendChild(r); } else if (f.type==='organLost'){ const r=html('<div class="prop"><label>Min Organs</label><input type="number" class="mn" style="width:80px;"></div>'); r.querySelector('.mn').value=f.min||2; r.querySelector('.mn').onchange=e=>{ f.min=parseInt(e.target.value)||1; }; card.appendChild(r); } else if (f.type==='tempOut'){ const r=html('<div class="prop"><label>MinT</label><input type="number" step="0.1" class="minT" style="width:70px;"> <label style="margin-left:6px;">MaxT</label><input type="number" step="0.1" class="maxT" style="width:70px;"> <label style="margin-left:6px;">Grace</label><input type="number" class="gr" style="width:70px;"></div>'); r.querySelector('.minT').value=f.minT||10; r.querySelector('.minT').onchange=e=>{ f.minT=parseFloat(e.target.value)||0; }; r.querySelector('.maxT').value=f.maxT||60; r.querySelector('.maxT').onchange=e=>{ f.maxT=parseFloat(e.target.value)||0; }; r.querySelector('.gr').value=f.grace||200; r.querySelector('.gr').onchange=e=>{ f.grace=parseInt(e.target.value)||60; }; card.appendChild(r); } else if (f.type==='timeLimit'){ const r=html('<div class="prop"><label>Limit Ticks</label><input type="number" class="lim" style="width:100px;"></div>'); r.querySelector('.lim').value=f.limit||2000; r.querySelector('.lim').onchange=e=>{ f.limit=parseInt(e.target.value)||1000; }; card.appendChild(r); } const del=document.createElement('button'); del.className='secondary'; del.textContent='Delete'; del.onclick=()=>{ S.fails.splice(i,1); renderGoals(); }; card.appendChild(del); return card; }
      function renderGoals(){ colR.innerHTML='<div style="font-weight:600;margin-bottom:6px;">Goals & Fails</div>'; S.goals.forEach((g,i)=> colR.appendChild(goalCard(g,i))); const addG=html('<div style="display:flex;gap:6px;margin:4px 0;"> <select class="gt"></select><button class="secondary addG">+ goal</button></div>'); const sel=addG.querySelector('.gt'); ['survive','maintainChem','produceChem','produceTotal','organCount','tempInRange'].forEach(k=>{ const o=document.createElement('option'); o.value=k; o.textContent=k; sel.appendChild(o); }); addG.querySelector('.addG').onclick=()=>{ const t=sel.value; if (t==='survive') S.goals.push({ type:'survive', ticks:1000 }); else if (t==='maintainChem') S.goals.push({ type:'maintainChem', chem:'A', min:0.1, duration:300 }); else if (t==='produceChem') S.goals.push({ type:'produceChem', chem:'A', amount:10 }); else if (t==='produceTotal') S.goals.push({ type:'produceTotal', chem:'A', amount:20 }); else if (t==='organCount') S.goals.push({ type:'organCount', count:6 }); else if (t==='tempInRange') S.goals.push({ type:'tempInRange', minT:15, maxT:40, duration:300 }); renderGoals(); }; colR.appendChild(addG); S.fails.forEach((f,i)=> colR.appendChild(failCard(f,i))); const addF=html('<div style="display:flex;gap:6px;margin:6px 0;"> <select class="ft"></select><button class="secondary addF">+ fail</button></div>'); const sf=addF.querySelector('.ft'); ['chemBelow','chemAbove','organLost','tempOut','timeLimit'].forEach(k=>{ const o=document.createElement('option'); o.value=k; o.textContent=k; sf.appendChild(o); }); addF.querySelector('.addF').onclick=()=>{ const t=sf.value; if (t==='chemBelow') S.fails.push({ type:'chemBelow', chem:'A', min:0.05, grace:200 }); else if (t==='chemAbove') S.fails.push({ type:'chemAbove', chem:'A', max:0.6, grace:200 }); else if (t==='organLost') S.fails.push({ type:'organLost', min:2 }); else if (t==='tempOut') S.fails.push({ type:'tempOut', minT:10, maxT:60, grace:200 }); else if (t==='timeLimit') S.fails.push({ type:'timeLimit', limit:2000 }); renderGoals(); }; colR.appendChild(addF); }
  function compileStructuredScript(){ if(S.meta && S.meta.preset){ return item.script||''; } try { const json = JSON.stringify({ meta:S.meta, start:S.start, goals:S.goals, fails:S.fails, options:S.options }); const esc=json.replace(/`/g,'\\`'); const script = `// Auto-generated from structured designer\nconst __structured = JSON.parse(\`${esc}\`);\nlet __progress;\nfunction onStart(){ const apiStruct = __structured; const opt=apiStruct.options||{}; api.state.world.buildLocked=!!opt.locked; api.state.world.mutations={ enabled:!!opt.mutations, rate:1 }; const organs=[]; function addOrg(t,x,y){ return api.addOrgan({ type:t, x,y }); } const layout=apiStruct.start.layout||'line'; const list=[]; apiStruct.start.organs.forEach(o=>{ for(let i=0;i<(o.count||1);i++){ list.push(o.type); } }); const cx=400, cy=300; const n=list.length; const spacing=120; list.forEach((t,i)=>{ let x=cx, y=cy; if(layout==='line'){ x = 200 + i*spacing; y=cy; } else if(layout==='ring'){ const ang = (i/n)*Math.PI*2; x = cx + Math.cos(ang)*180; y = cy + Math.sin(ang)*180; } else if(layout==='grid'){ const cols=Math.ceil(Math.sqrt(n)); const col=i%cols; const row=Math.floor(i/cols); x = 220 + col*140; y = 160 + row*140; } else if(layout==='cluster'){ x = cx + (Math.random()-0.5)*220; y = cy + (Math.random()-0.5)*220; } const o = addOrg(t,x,y); organs.push(o); }); for(let i=0;i<organs.length-1;i++){ api.addConnector(organs[i].id, organs[i+1].id); } if ((apiStruct.start.chemMode||'inject')==='bubble' && apiStruct.start.chemicals[0]){ const first=apiStruct.start.chemicals[0]; api.setBubble({ enabled:true, chemId:first.id, rate:0.02 }); } else { (apiStruct.start.chemicals||[]).forEach(c=>{ api.injectChemical(c.id, parseFloat(c.amount)||0); }); } __progress = { tick:0, goals: (apiStruct.goals||[]).map(g=>Object.assign({ done:false, progress:0, counter:0 }, g)), fails:(apiStruct.fails||[]).map(f=>Object.assign({ triggered:false, counter:0 }, f)), win:false, fail:false }; }\nfunction onStep(){ if(!__progress||__progress.win||__progress.fail) return; const G=__progress; G.tick++; function sumChem(id){ let t=0; for(const o of api.organs){ if(o.inventory&&o.inventory[id]) t+=o.inventory[id]; } return t; } function avgTemp(){ let t=0,c=0; for(const o of api.organs){ if(typeof o.temperature==='number'){ t+=o.temperature; c++; } } return c? t/c : 25; } // goals\nfor(const g of G.goals){ if(g.done) continue; if(g.type==='survive'){ if(G.tick>=g.ticks) g.done=true; } else if(g.type==='maintainChem'){ if(sumChem(g.chem)>=parseFloat(g.min)){ g.progress++; if(g.progress>=g.duration) g.done=true; } else g.progress=0; } else if(g.type==='produceChem'||g.type==='produceTotal'){ if(sumChem(g.chem)>=parseFloat(g.amount)) g.done=true; } else if(g.type==='organCount'){ if(api.organs.length >= (g.count||1)) g.done=true; } else if(g.type==='tempInRange'){ const at=avgTemp(); if(at>=parseFloat(g.minT)&&at<=parseFloat(g.maxT)){ g.counter++; if(g.counter>=g.duration) g.done=true; } else g.counter=0; } } // fails\nfor(const f of G.fails){ if(f.triggered) continue; if(f.type==='chemBelow'){ if(sumChem(f.chem)<parseFloat(f.min)) { f.counter++; if(f.counter>f.grace) f.triggered=true; } else f.counter=0; } else if(f.type==='chemAbove'){ if(sumChem(f.chem)>parseFloat(f.max)) { f.counter++; if(f.counter>f.grace) f.triggered=true; } else f.counter=0; } else if(f.type==='organLost'){ if(api.organs.length < (f.min||1)) f.triggered=true; } else if(f.type==='tempOut'){ const at=avgTemp(); if(at<parseFloat(f.minT)||at>parseFloat(f.maxT)){ f.counter++; if(f.counter>f.grace) f.triggered=true; } else f.counter=0; } else if(f.type==='timeLimit'){ if(G.tick>f.limit){ const allDone=G.goals.every(x=>x.done); if(!allDone) f.triggered=true; } } } const allGoalsDone = G.goals.length && G.goals.every(g=>g.done); const anyFail = G.fails.some(f=>f.triggered); if(allGoalsDone){ G.win=true; } if(anyFail){ G.fail=true; } }\nfunction onHud(api){ if(!__progress) return '...'; const G=__progress; const parts=[]; parts.push('t:'+G.tick); parts.push('goals:'+G.goals.filter(g=>g.done).length+'/'+G.goals.length); if(G.win) parts.push('WIN'); if(G.fail){ const why=(G.fails.find(f=>f.triggered)||{}).type; parts.push('FAIL:'+why); } return parts.join(' | '); }`; return script; } catch(e){ console.error('compile error', e); return item.script||''; } }
      function renderAll(){ renderMeta(); renderStart(); renderGoals(); }
      btnRand.onclick=()=>{ doRandomize(); };
      btnCompile.onclick=()=>{ item.script = compileStructuredScript(); markDirty(); };
      btnPlay.onclick=()=>{ if(S.options.autoCompile) item.script = compileStructuredScript(); item.id=S.meta.id; item.name=S.meta.name; item.description=S.meta.description; item.data={ structured:S }; if(onSaved) onSaved(); overlay.remove(); markDirty(); startScriptScenario(item); };
      btnSave.onclick=()=>{ item.id=S.meta.id; item.name=S.meta.name; item.description=S.meta.description; item.data={ structured:S }; if(S.options.autoCompile) item.script = compileStructuredScript(); if (onSaved) onSaved(); overlay.remove(); markDirty(); };
      btnClose.onclick=()=>overlay.remove();
      renderAll();
      document.body.appendChild(overlay);
    }
  function editAesthetics(){
      panel.innerHTML='';
      const list = document.createElement('div'); panel.appendChild(list);
      const note = html(`<div class="muted" style="margin-bottom:6px;">Capture and share look presets (background, grid, vignette, packets, labels).</div>`);
      panel.appendChild(note);
      function rowUI(item, idx){
        const r = html(`<div class="row" style="align-items:center;gap:6px;margin:4px 0;">
          <input class="name" placeholder="Name" value="${item.name||''}">
          <button class="secondary del">x</button>
        </div>`);
        r.querySelector('.name').onchange=(e)=>{ item.name=e.target.value; };
        r.querySelector('.del').onclick=()=>{ W.aesthetics.splice(idx,1); render(); };
        return r;
      }
      function render(){ list.innerHTML=''; W.aesthetics.forEach((a,i)=> list.appendChild(rowUI(a,i))); }
      const add = document.createElement('button'); add.className='tool'; add.textContent='+ Capture current look'; add.onclick=()=>{ W.aesthetics.push({ name: `Look ${W.aesthetics.length+1}`, values: JSON.parse(JSON.stringify(getAesthetics())) }); render(); };
      panel.appendChild(add);
      render();
    }

    // Scenario Visual Scripter
    function openScenarioScripter(item, onSaved){
      const overlay = document.createElement('div'); overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background=(state.ui.theme==='light'?'rgba(255,255,255,0.98)':'rgba(10,12,20,0.98)'); overlay.style.zIndex='10000'; overlay.style.display='flex'; overlay.style.flexDirection='column';
      const bar = document.createElement('div'); bar.className='title-bar'; bar.style.display='flex'; bar.style.justifyContent='space-between'; bar.style.alignItems='center'; bar.style.padding='8px 12px';
      const title = document.createElement('div'); title.textContent = `Scenario Visual Scripter: ${item.name||item.id}`; title.style.fontWeight='600';
      const right = document.createElement('div'); right.style.display='flex'; right.style.gap='8px';
      const btnSave = document.createElement('button'); btnSave.className='tool'; btnSave.textContent='Save';
      const btnClose = document.createElement('button'); btnClose.className='tool'; btnClose.textContent='Close'; btnClose.onclick=()=>overlay.remove();
      right.appendChild(btnSave); right.appendChild(btnClose); bar.appendChild(title); bar.appendChild(right); overlay.appendChild(bar);
      const body = document.createElement('div'); body.style.display='grid'; body.style.gridTemplateColumns='260px 1fr 320px'; body.style.gap='8px'; body.style.padding='8px 12px'; body.style.flex='1'; overlay.appendChild(body);
  const palette = document.createElement('div'); palette.className='card'; palette.style.padding='10px'; palette.style.overflow='auto'; palette.style.maxHeight='calc(100vh - 120px)'; palette.innerHTML = `<div style="font-weight:600;margin-bottom:6px;">Blocks</div>`; body.appendChild(palette);
  const canvas = document.createElement('div'); canvas.className='card'; canvas.style.position='relative'; canvas.style.overflow='auto'; canvas.style.minHeight='520px'; body.appendChild(canvas);
      const inspector = document.createElement('div'); inspector.className='card'; inspector.style.padding='10px'; inspector.style.overflow='auto'; body.appendChild(inspector);
      document.body.appendChild(overlay);

      // Graph state
      let nodes = Array.isArray(item.vscene?.nodes) ? JSON.parse(JSON.stringify(item.vscene.nodes)) : [];
      let links = Array.isArray(item.vscene?.links) ? JSON.parse(JSON.stringify(item.vscene.links)) : [];
      let nodeSeq = nodes.reduce((m,n)=>{ const k=parseInt(String(n.id).replace(/^n/,''),10); return isNaN(k)?m:Math.max(m,k); }, 0);
      let selectedId = null;

      // Node library
      const TYPES = [
        { id:'start', name:'Start', cat:'flow' },
        { id:'onStart', name:'onStart', cat:'flow' },
        { id:'onStep', name:'onStep', cat:'flow' },
        { id:'onDraw', name:'onDraw', cat:'flow' },
        { id:'onHud', name:'onHud', cat:'flow' },
        { id:'addOrgan', name:'Add Organ', cat:'actions', fields:[{k:'type', t:'text', d:'pump'},{k:'x', t:'number', d:0},{k:'y', t:'number', d:0},{k:'name', t:'text', d:''}] },
        { id:'addConnector', name:'Add Connector', cat:'actions', fields:[{k:'a', t:'text', d:''},{k:'b', t:'text', d:''}] },
        { id:'inject', name:'Inject Chemical', cat:'actions', fields:[{k:'id', t:'text', d:''},{k:'chem', t:'text', d:'A'},{k:'amt', t:'number', d:1}] },
        { id:'setBubble', name:'Set Bubble', cat:'actions', fields:[{k:'x', t:'number', d:400},{k:'y', t:'number', d:260},{k:'r', t:'number', d:360}] },
        { id:'if', name:'If', cat:'logic', fields:[{k:'left', t:'text', d:'data.speed'},{k:'op', t:'select', d:'>', opts:['>','<','==','!=','>=','<=']},{k:'right', t:'text', d:'0.5'}], outputs:2 },
        { id:'loop', name:'Loop', cat:'logic', fields:[{k:'count', t:'number', d:4}] },
        { id:'setData', name:'Set Data', cat:'data', fields:[{k:'path', t:'text', d:'data.key'},{k:'value', t:'text', d:'1'}] },
        { id:'mutate', name:'Mutate Value', cat:'data', fields:[{k:'path', t:'text', d:'data.value'},{k:'expr', t:'text', d:'(prev||0)+1'}] },
        { id:'canvas', name:'Draw Circle', cat:'draw', fields:[{k:'x', t:'text', d:'bubble.x'},{k:'y', t:'text', d:'bubble.y'},{k:'r', t:'number', d:12},{k:'color', t:'text', d:'#31c3ff'}] },
        { id:'hud', name:'HUD Text', cat:'draw', fields:[{k:'text', t:'text', d:'Running'}] },
      ];

      // Palette UI
      function renderPalette(){
        palette.innerHTML = `<div style="font-weight:600;margin-bottom:6px;">Blocks</div>`;
        const cats = ['flow','actions','logic','data','draw'];
        cats.forEach(cat=>{
          const h=document.createElement('div'); h.className='muted'; h.textContent=cat; h.style.margin='6px 0 2px'; palette.appendChild(h);
          TYPES.filter(t=>t.cat===cat).forEach(t=>{
            const b=document.createElement('button'); b.className='tool'; b.textContent=t.name; b.style.display='block'; b.style.margin='4px 0'; b.onclick=()=> addNode(t.id); palette.appendChild(b);
          });
        });
      }

      // Graph helpers
      function ensureRoots(){ if (!nodes.find(n=>n.type==='onStart')) nodes.push({ id:'n'+(++nodeSeq), type:'onStart', x:60,y:80, fields:{} }); if (!nodes.find(n=>n.type==='onStep')) nodes.push({ id:'n'+(++nodeSeq), type:'onStep', x:60,y:200, fields:{} }); if (!nodes.find(n=>n.type==='onDraw')) nodes.push({ id:'n'+(++nodeSeq), type:'onDraw', x:60,y:320, fields:{} }); if (!nodes.find(n=>n.type==='onHud')) nodes.push({ id:'n'+(++nodeSeq), type:'onHud', x:60,y:440, fields:{} }); }
      function addNode(type){ const def=TYPES.find(t=>t.id===type)||{fields:[]}; const f={}; (def.fields||[]).forEach(fd=> f[fd.k]=fd.d ); nodes.push({ id:'n'+(++nodeSeq), type, x:200, y:120, fields:f }); render(); }
      function nodeById(id){ return nodes.find(n=>n.id===id); }
      function outLinks(id){ return links.filter(l=>l.from===id); }
      function inLinks(id){ return links.filter(l=>l.to===id); }
      function connect(a,b,port=0){ if (a===b) return; if (!nodeById(a)||!nodeById(b)) return; if (links.find(l=>l.from===a && l.to===b && (l.port||0)===port)) return; links.push({ from:a, to:b, port }); render(); }
      function removeNode(id){ nodes = nodes.filter(n=>n.id!==id); links = links.filter(l=>l.from!==id && l.to!==id); if (selectedId===id) selectedId=null; render(); }

      // Canvas scene
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg'); svg.setAttribute('width','100%'); svg.setAttribute('height','100%'); svg.style.position='absolute'; svg.style.inset='0'; svg.style.pointerEvents='none'; canvas.appendChild(svg);
  // Spacer to enable scrolling beyond the visible area for large node graphs
  const __vsSpacer = document.createElement('div'); __vsSpacer.style.width='2000px'; __vsSpacer.style.height='1400px'; canvas.appendChild(__vsSpacer);
      function nodeEl(n){
        const el=document.createElement('div'); el.className='card'; el.style.position='absolute'; el.style.left=n.x+'px'; el.style.top=n.y+'px'; el.style.width='200px'; el.style.padding='8px'; el.style.cursor='default';
        const head=document.createElement('div'); head.className='row'; head.style.justifyContent='space-between'; const title=document.createElement('div'); title.style.fontWeight='600'; title.textContent = TYPES.find(t=>t.id===n.type)?.name || n.type; head.appendChild(title);
        const tools=document.createElement('div'); const del=document.createElement('button'); del.className='secondary'; del.textContent='✕'; del.onclick=(e)=>{ e.stopPropagation(); removeNode(n.id); }; tools.appendChild(del); head.appendChild(tools); el.appendChild(head);
        // ports
        const ports=document.createElement('div'); ports.style.display='flex'; ports.style.justifyContent='space-between'; ports.style.marginTop='6px';
        const left=document.createElement('div'); left.style.display='flex'; left.style.gap='6px'; if (!['onStart','onStep','onDraw','onHud'].includes(n.type)){ const inP=document.createElement('div'); inP.style.width='12px'; inP.style.height='12px'; inP.style.borderRadius='50%'; inP.style.background='#888'; inP.title='Input'; inP.onclick=(e)=>{ e.stopPropagation(); pending.from && connect(pending.from, n.id, pending.port||0); pending.from=null; pending.port=0; }; left.appendChild(inP); } ports.appendChild(left);
        const rightP=document.createElement('div'); rightP.style.display='flex'; rightP.style.gap='10px'; let outs=1; if (n.type==='if') outs=2;
        if (n.type==='if'){
          // THEN port (0)
          const wrapThen=document.createElement('div'); wrapThen.style.display='flex'; wrapThen.style.alignItems='center'; wrapThen.style.gap='4px';
          const outThen=document.createElement('div'); outThen.style.width='12px'; outThen.style.height='12px'; outThen.style.borderRadius='50%'; outThen.style.background='#888'; outThen.title='then'; outThen.onclick=(e)=>{ e.stopPropagation(); pending.from=n.id; pending.port=0; };
          const lblThen=document.createElement('span'); lblThen.className='muted'; lblThen.textContent='then';
          wrapThen.appendChild(outThen); wrapThen.appendChild(lblThen); rightP.appendChild(wrapThen);
          // ELSE port (1)
          const wrapElse=document.createElement('div'); wrapElse.style.display='flex'; wrapElse.style.alignItems='center'; wrapElse.style.gap='4px';
          const outElse=document.createElement('div'); outElse.style.width='12px'; outElse.style.height='12px'; outElse.style.borderRadius='50%'; outElse.style.background='#888'; outElse.title='else'; outElse.onclick=(e)=>{ e.stopPropagation(); pending.from=n.id; pending.port=1; };
          const lblElse=document.createElement('span'); lblElse.className='muted'; lblElse.textContent='else';
          wrapElse.appendChild(outElse); wrapElse.appendChild(lblElse); rightP.appendChild(wrapElse);
        } else {
          for (let i=0;i<outs;i++){
            const outP=document.createElement('div'); outP.style.width='12px'; outP.style.height='12px'; outP.style.borderRadius='50%'; outP.style.background='#888'; outP.title='Output '+(i+1); outP.onclick=(e)=>{ e.stopPropagation(); pending.from=n.id; pending.port=i; }; rightP.appendChild(outP);
          }
        }
        ports.appendChild(rightP); el.appendChild(ports);
        // select & drag
        el.onclick=()=>{ selectedId=n.id; renderInspector(); };
        let drag=false,sx=0,sy=0,ox=0,oy=0; head.onmousedown=(e)=>{ drag=true; sx=e.clientX; sy=e.clientY; ox=n.x; oy=n.y; document.body.style.userSelect='none'; }; window.addEventListener('mousemove',(e)=>{ if(!drag) return; const dx=e.clientX-sx, dy=e.clientY-sy; n.x=Math.max(20,ox+dx); n.y=Math.max(20,oy+dy); el.style.left=n.x+'px'; el.style.top=n.y+'px'; renderLinks(); }); window.addEventListener('mouseup',()=>{ if(drag){ drag=false; document.body.style.userSelect=''; } });
        return el;
      }
      function renderLinks(){ while (svg.firstChild) svg.removeChild(svg.firstChild); function outA(n,port=0){ const x=n.x+200, y=n.y+30 + (port?10:-10); return {x,y}; } function inA(n){ return { x:n.x, y:n.y+30 }; } for (const l of links){ const a=nodeById(l.from), b=nodeById(l.to); if(!a||!b) continue; const A=outA(a,l.port||0), B=inA(b); const path=document.createElementNS('http://www.w3.org/2000/svg','path'); const c1x=A.x+60,c1y=A.y,c2x=B.x-60,c2y=B.y; path.setAttribute('d',`M ${A.x} ${A.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${B.x} ${B.y}`); path.setAttribute('stroke', state.ui.theme==='light'?'#222':'#8aa0ff'); path.setAttribute('fill','none'); path.setAttribute('stroke-width','2'); svg.appendChild(path); } }
      function renderNodes(){ canvas.querySelectorAll('.node').forEach(n=>n.remove()); while (canvas.firstChild && canvas.firstChild!==svg) canvas.removeChild(canvas.firstChild); canvas.appendChild(svg); nodes.forEach(n=>{ const el=nodeEl(n); el.classList.add('node'); canvas.appendChild(el); }); }
      function fieldInput(fd, n){ const row=document.createElement('div'); row.className='row'; row.style.gap='6px'; const lab=document.createElement('span'); lab.className='muted'; lab.textContent=fd.k; row.appendChild(lab); let inp; if (fd.t==='number'){ inp=document.createElement('input'); inp.type='number'; inp.step='0.1'; inp.value=n.fields[fd.k]??fd.d; inp.onchange=(e)=>{ n.fields[fd.k]=parseFloat(e.target.value)||0; }; } else if (fd.t==='select'){ inp=document.createElement('select'); (fd.opts||[]).forEach(o=>{ const opt=document.createElement('option'); opt.value=o; opt.textContent=o; inp.appendChild(opt); }); inp.value=n.fields[fd.k]??fd.d; inp.onchange=(e)=>{ n.fields[fd.k]=e.target.value; }; } else { inp=document.createElement('input'); inp.value=n.fields[fd.k]??fd.d; inp.onchange=(e)=>{ n.fields[fd.k]=e.target.value; }; } row.appendChild(inp); return row; }
  function renderInspector(){ inspector.innerHTML=''; const n=nodes.find(x=>x.id===selectedId); if(!n){ inspector.appendChild(html('<div class="muted">Select a node</div>')); return; } const head=document.createElement('div'); head.style.fontWeight='600'; head.textContent=TYPES.find(t=>t.id===n.type)?.name||n.type; head.style.marginBottom='6px'; inspector.appendChild(head); (TYPES.find(t=>t.id===n.type)?.fields||[]).forEach(fd=> inspector.appendChild(fieldInput(fd, n)) ); if (n.type==='if'){ const tip=document.createElement('div'); tip.className='muted'; tip.style.marginTop='6px'; tip.textContent='Outputs: then (left) • else (right)'; inspector.appendChild(tip); } }

      // Codegen
      function emitAction(n){ if (n.type==='addOrgan'){ const t=n.fields.type||'pump', x=n.fields.x||0, y=n.fields.y||0, nm=(n.fields.name||'').replace(/`/g,''); return `api.addOrgan(${JSON.stringify(t)}, ${x}, ${y}, (o)=>{ o.name=${JSON.stringify(nm)}; });`; } if (n.type==='addConnector'){ return `api.addConnector(${JSON.stringify(n.fields.a||'')}, ${JSON.stringify(n.fields.b||'')});`; } if (n.type==='inject'){ const id=n.fields.id||'', chem=n.fields.chem||'A', amt=Number(n.fields.amt||0); return `api.injectChemical(${JSON.stringify(id)}, ${JSON.stringify(chem)}, ${amt});`; } if (n.type==='setBubble'){ const x=n.fields.x||400, y=n.fields.y||260, r=n.fields.r||360; return `api.setBubble({ x:${x}, y:${y}, radius:${r}, enabled:true });`; } if (n.type==='setData'){ return `try{ ${n.fields.path} = (${n.fields.value}); }catch{}`; } if (n.type==='mutate'){ return `try{ const prev = (${n.fields.path}); ${n.fields.path} = ((${n.fields.expr})); }catch{}`; } if (n.type==='canvas'){ const x=n.fields.x||'bubble.x', y=n.fields.y||'bubble.y', r=n.fields.r||12, c=(n.fields.color||'#31c3ff'); return `ctx.save(); ctx.fillStyle=${JSON.stringify(c)}; ctx.beginPath(); ctx.arc(${x}, ${y}, ${r}, 0, TAU); ctx.fill(); ctx.restore();`; } if (n.type==='hud'){ return `__hud.push(String(${JSON.stringify(n.fields.text||'Running')}));`; } return ''; }
      function successors(n){ return outLinks(n.id).map(l=>({ node: nodeById(l.to), port: l.port||0 })).filter(x=>x.node); }
      function genFor(rootType){
        const roots = nodes.filter(n=>n.type===rootType); const lines=[]; const tab='  ';
  function walk(n, indent){ if (!n) return; const code = emitAction(n); if (code) lines.push(tab.repeat(indent)+code); if (n.type==='if'){ const outs=successors(n); const yes=outs.find(o=>o.port===0)?.node; const no=outs.find(o=>o.port===1)?.node; const cond = `((${n.fields.left}) ${n.fields.op||'>'} (${n.fields.right}))`; lines.push(tab.repeat(indent)+`if ${cond} {`); if (yes){ lines.push(tab.repeat(indent+1)+`// then`); } walk(yes, indent+1); lines.push(tab.repeat(indent)+'} else {'); if (no){ lines.push(tab.repeat(indent+1)+`// else`); } walk(no, indent+1); lines.push(tab.repeat(indent)+'}'); } else if (n.type==='loop'){ const cnt=Math.max(0, parseInt(n.fields.count||0,10)||0); const next = successors(n)[0]?.node; lines.push(tab.repeat(indent)+`for (let __i=0; __i<${cnt}; __i++){`); walk(next, indent+1); lines.push(tab.repeat(indent)+'}'); } else { const nxt = successors(n)[0]?.node; walk(nxt, indent); } }
        roots.forEach(r=> walk(successors(r)[0]?.node, 1));
        return lines.join('\n');
      }
      function buildScript(){
        const onStart = genFor('onStart');
        const onStep  = genFor('onStep');
        const onDraw  = genFor('onDraw');
        const onHud   = genFor('onHud');
        const script = `onStart(){\n${onStart}\n}\n\nonStep(){\n${onStep}\n}\n\nonDraw(api, ctx){\n${onDraw}\n}\n\nonHud(api){\nconst __hud=[];\n${onHud}\nreturn __hud.join(' | ');\n}`;
        return script;
      }

      // Render all
      function render(){ ensureRoots(); renderPalette(); renderNodes(); renderLinks(); renderInspector(); }
      const pending = { from:null, port:0 };
      render();

      btnSave.onclick=()=>{
        item.vscene = { nodes, links };
        item.script = buildScript();
        if (typeof onSaved==='function') onSaved();
        markDirty(); overlay.remove();
      };
    }
    function editConnectors(){
      panel.innerHTML='';
      const note = html(`<div class="muted" style="margin-bottom:6px;">Define connector presets for mods (type, defaults, styles).</div>`);
      panel.appendChild(note);
      const list = document.createElement('div'); panel.appendChild(list);
      function rowUI(item, idx){
        const r = html(`<div class="card" style="padding:8px;margin:6px 0;">
          <div class="row" style="justify-content:space-between;">
            <div class="kv"><span>${item.name||'Connector'}</span><span class="badge">${item.id||'id'}</span></div>
            <button class="secondary del">Delete</button>
          </div>
          <div class="row" style="gap:6px;margin-top:6px;">
            <input class="id" placeholder="id" value="${item.id||''}" style="width:90px">
            <input class="name" placeholder="name" value="${item.name||''}">
            <select class="ctype">
              <option value="canal">canal</option>
              <option value="flap">flap</option>
              <option value="flap-branch">flap-branch</option>
              <option value="membrane">membrane</option>
              <option value="link">link</option>
            </select>
          </div>
          <div class="prop"><label>Description</label><input class="desc" value="${item.desc||''}"></div>
          <div class="prop"><label>Defaults</label>
            <div class="row" style="gap:6px;">
              <label class="muted">open</label><input class="p-enabled" type="checkbox" ${item.props?.enabled!==false?'checked':''}>
              <label class="muted">openness</label><input class="p-open" type="number" min="0" max="1" step="0.05" value="${item.props?.openness??0.5}" style="width:80px">
              <label class="muted">allowTag</label><input class="p-tag" placeholder="nutrient" value="${item.props?.allowTag??''}" style="width:110px">
              <label class="muted">allowIds</label><input class="p-ids" placeholder="A,B" value="${(item.props?.allowChemIds||[]).join(',')}" style="width:120px">
            </div>
          </div>
        </div>`);
        r.querySelector('.id').onchange=(e)=>{ item.id=(e.target.value||'').trim(); };
        r.querySelector('.name').onchange=(e)=>{ item.name=e.target.value; };
        const ctype = r.querySelector('.ctype'); ctype.value = item.type||'canal'; ctype.onchange=()=>{ item.type=ctype.value; };
        r.querySelector('.desc').onchange=(e)=>{ item.desc=e.target.value; };
        r.querySelector('.p-enabled').onchange=(e)=>{ item.props={...(item.props||{}), enabled: !!e.target.checked}; };
        r.querySelector('.p-open').onchange=(e)=>{ item.props={...(item.props||{}), openness: Math.max(0, Math.min(1, parseFloat(e.target.value)||0))}; };
        r.querySelector('.p-tag').onchange=(e)=>{ item.props={...(item.props||{}), allowTag: (e.target.value||'')||null}; };
        r.querySelector('.p-ids').onchange=(e)=>{ const vals=(e.target.value||'').split(',').map(s=>s.trim()).filter(Boolean); item.props={...(item.props||{}), allowChemIds: vals}; };
        r.querySelector('.del').onclick=()=>{ W.connectors.splice(idx,1); render(); };
        return r;
      }
      function render(){ list.innerHTML=''; (W.connectors||[]).forEach((c,i)=> list.appendChild(rowUI(c,i))); }
      const add = document.createElement('button'); add.className='tool'; add.textContent='+ Add connector preset';
      add.onclick=()=>{ (W.connectors|| (W.connectors=[])).push({ id:'connA', name:'Connector', type:'canal', desc:'', props:{ enabled:true, openness:0.5, allowTag:'', allowChemIds:[] } }); render(); };
      panel.appendChild(add); render();
    }
    function editWalls(){
      panel.innerHTML='';
      const note = html(`<div class="muted" style="margin-bottom:6px;">Define wall/bubble presets for mods.</div>`);
      panel.appendChild(note);
      const list = document.createElement('div'); panel.appendChild(list);
      function rowUI(item, idx){
        const r = html(`<div class="card" style="padding:8px;margin:6px 0;">
          <div class="row" style="justify-content:space-between;">
            <div class="kv"><span>${item.name||'Wall'}</span><span class="badge">${item.id||'id'}</span></div>
            <button class="secondary del">Delete</button>
          </div>
          <div class="row" style="gap:6px;margin-top:6px;">
            <input class="id" placeholder="id" value="${item.id||''}" style="width:90px">
            <input class="name" placeholder="name" value="${item.name||''}">
            <select class="wtype">
              <option value="protect">protect</option>
              <option value="absorb">absorb</option>
              <option value="emit">emit</option>
              <option value="excrete">excrete</option>
            </select>
          </div>
          <div class="prop"><label>Description</label><input class="desc" value="${item.desc||''}"></div>
          <div class="prop"><label>Props</label>
            <div class="row" style="gap:6px;">
              <label class="muted">permeability</label><input class="p-perm" type="number" min="0" max="1" step="0.05" value="${item.props?.permeability??0.2}" style="width:90px">
              <label class="muted">allowTag</label><input class="p-tag" placeholder="" value="${item.props?.allowTag??''}" style="width:110px">
              <label class="muted">allowIds</label><input class="p-ids" placeholder="A,B" value="${(item.props?.allowChemIds||[]).join(',')}" style="width:120px">
              <label class="muted">chemId</label><input class="p-cid" placeholder="A" value="${item.props?.chemId??''}" style="width:70px">
              <label class="muted">rate</label><input class="p-rate" type="number" min="0" max="0.5" step="0.005" value="${item.props?.rate??0}" style="width:90px">
              <label class="muted">targetTag</label><input class="p-ttag" placeholder="toxin" value="${item.props?.targetTag??''}" style="width:110px">
              <label class="muted">color</label><input class="p-color" type="color" value="${/^#([0-9a-f]{6})$/i.test(item.props?.color||'')?item.props.color:'#445566'}" style="width:42px;height:28px">
              <label class="muted">width</label><input class="p-width" type="number" min="2" max="16" step="1" value="${item.props?.width??6}" style="width:70px">
            </div>
          </div>
        </div>`);
        r.querySelector('.id').onchange=(e)=>{ item.id=(e.target.value||'').trim(); };
        r.querySelector('.name').onchange=(e)=>{ item.name=e.target.value; };
        const t = r.querySelector('.wtype'); t.value=item.type||'protect'; t.onchange=()=>{ item.type=t.value; };
        r.querySelector('.desc').onchange=(e)=>{ item.desc=e.target.value; };
        r.querySelector('.p-perm').onchange=(e)=>{ item.props={...(item.props||{}), permeability: Math.max(0, Math.min(1, parseFloat(e.target.value)||0))}; };
        r.querySelector('.p-tag').onchange=(e)=>{ item.props={...(item.props||{}), allowTag: (e.target.value||'')||null}; };
        r.querySelector('.p-ids').onchange=(e)=>{ const vals=(e.target.value||'').split(',').map(s=>s.trim()).filter(Boolean); item.props={...(item.props||{}), allowChemIds: vals}; };
        r.querySelector('.p-cid').onchange=(e)=>{ item.props={...(item.props||{}), chemId: (e.target.value||'')}; };
        r.querySelector('.p-rate').onchange=(e)=>{ item.props={...(item.props||{}), rate: Math.max(0, parseFloat(e.target.value)||0)}; };
        r.querySelector('.p-ttag').onchange=(e)=>{ item.props={...(item.props||{}), targetTag: (e.target.value||'')}; };
        r.querySelector('.p-color').onchange=(e)=>{ item.props={...(item.props||{}), color: e.target.value}; };
        r.querySelector('.p-width').onchange=(e)=>{ item.props={...(item.props||{}), width: Math.max(2, parseInt(e.target.value,10)||6)}; };
        r.querySelector('.del').onclick=()=>{ W.walls.splice(idx,1); render(); };
        return r;
      }
      function render(){ list.innerHTML=''; (W.walls||[]).forEach((w,i)=> list.appendChild(rowUI(w,i))); }
      const add = document.createElement('button'); add.className='tool'; add.textContent='+ Add wall preset';
      add.onclick=()=>{ (W.walls || (W.walls=[])).push({ id:'wallA', name:'Wall', type:'protect', desc:'', props:{ permeability:0.2, allowTag:'', allowChemIds:[], color:'#445566', width:6, chemId:'A', rate:0.01, targetTag:'toxin' } }); render(); };
      panel.appendChild(add); render();
    }
    function editBlocks(){
      panel.innerHTML='';
      const note = html(`<div class="muted" style="margin-bottom:6px;">Create custom block types for the visual editor. Use a DSL template with {{param}} placeholders.</div>`);
      panel.appendChild(note);
      const list = document.createElement('div'); panel.appendChild(list);
      function rowUI(item, idx){
        const r = html(`<div class="card" style="padding:8px;margin:6px 0;">
          <div class="row" style="justify-content:space-between;">
            <div class="kv"><span>${item.name||'Block'}</span><span class="badge">${item.id||'id'}</span></div>
            <button class="secondary del">Delete</button>
          </div>
          <div class="row" style="gap:6px;margin-top:6px;">
            <input class="id" placeholder="id" value="${item.id||''}" style="width:90px">
            <input class="name" placeholder="name" value="${item.name||''}">
            <input class="color" type="color" value="${/^#([0-9a-f]{6})$/i.test(item.color||'')?item.color:'#8aa0ff'}" style="width:42px;height:28px">
            <input class="cat" placeholder="category" value="${item.category||'custom'}" style="width:120px">
          </div>
          <div class="prop"><label>Params (comma-separated)</label><input class="params" placeholder="e.g., chem,amount" value="${(item.params||[]).join(',')}"></div>
          <div class="prop"><label>DSL Template</label>
            <div class="row" style="align-items:center; gap:6px; margin-bottom:4px;">
              <button class="tool vs">Open Visual Scripter</button>
              <span class="muted">Build visually and we’ll generate the template.</span>
            </div>
            <textarea class="tmpl" rows="3" placeholder="emit {{chem}} {{amount}}">${item.template||''}</textarea>
            <div class="muted">Use {{param}} to substitute; multiple lines allowed.</div>
          </div>
        </div>`);
        r.querySelector('.id').onchange=(e)=>{ item.id=(e.target.value||'').trim(); };
        r.querySelector('.name').onchange=(e)=>{ item.name=e.target.value; };
        r.querySelector('.color').onchange=(e)=>{ item.color=e.target.value; };
        r.querySelector('.cat').onchange=(e)=>{ item.category=e.target.value; };
        r.querySelector('.params').onchange=(e)=>{ item.params=(e.target.value||'').split(',').map(s=>s.trim()).filter(Boolean); };
        r.querySelector('.tmpl').onchange=(e)=>{ item.template=e.target.value; };
        r.querySelector('.vs').onclick=()=>{
          openBlockScripter(item, ()=>{
            // on save, reflect latest text and params into inputs
            r.querySelector('.tmpl').value = item.template||'';
            r.querySelector('.params').value = (item.params||[]).join(',');
          });
        };
        r.querySelector('.del').onclick=()=>{ W.blocks.splice(idx,1); render(); };
        return r;
      }
      function render(){ list.innerHTML=''; (W.blocks||[]).forEach((b,i)=> list.appendChild(rowUI(b,i))); }
      const add = document.createElement('button'); add.className='tool'; add.textContent='+ Add custom block';
      add.onclick=()=>{ (W.blocks||(W.blocks=[])).push({ id:'blk_'+(W.blocks.length+1), name:'Custom Block', color:'#8aa0ff', category:'custom', params:['chem','amount'], template:'emit {{chem}} {{amount}}' }); render(); };
      panel.appendChild(add); render();
    }

    function openBlockScripter(item, onSaved){
      const overlay = document.createElement('div'); overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background=(state.ui.theme==='light'?'rgba(255,255,255,0.98)':'rgba(10,12,20,0.98)'); overlay.style.zIndex='10000'; overlay.style.display='flex'; overlay.style.flexDirection='column';
      const bar = document.createElement('div'); bar.className='title-bar'; bar.style.display='flex'; bar.style.justifyContent='space-between'; bar.style.alignItems='center'; bar.style.padding='8px 12px';
      const title = document.createElement('div'); title.textContent = `Visual Scripter: ${item.name||item.id}`; title.style.fontWeight='600';
      const right = document.createElement('div'); right.style.display='flex'; right.style.gap='8px';
      const btnSave = document.createElement('button'); btnSave.className='tool'; btnSave.textContent='Save';
      const btnClose = document.createElement('button'); btnClose.className='tool'; btnClose.textContent='Close'; btnClose.onclick=()=>overlay.remove();
      right.appendChild(btnSave); right.appendChild(btnClose); bar.appendChild(title); bar.appendChild(right); overlay.appendChild(bar);

      const body = document.createElement('div'); body.style.display='grid'; body.style.gridTemplateColumns='240px 1fr 360px'; body.style.gap='8px'; body.style.padding='8px 12px'; body.style.flex='1';
  const palette = document.createElement('div'); palette.className='card'; palette.style.padding='10px'; palette.style.overflow='auto'; palette.style.maxHeight='calc(100vh - 160px)'; palette.innerHTML = `<div style="font-weight:600;margin-bottom:6px;">Blocks</div>`;
  const work = document.createElement('div'); work.className='card'; work.style.padding='0'; work.style.overflow='hidden'; work.style.position='relative';
  const rightPane = document.createElement('div'); rightPane.className='card'; rightPane.style.padding='10px'; rightPane.style.overflow='auto';

  // Params manager
      const paramsHead = document.createElement('div'); paramsHead.style.fontWeight='600'; paramsHead.textContent='Params'; rightPane.appendChild(paramsHead);
      const paramsList = document.createElement('div'); paramsList.style.display='flex'; paramsList.style.flexWrap='wrap'; paramsList.style.gap='6px'; paramsList.style.margin='6px 0'; rightPane.appendChild(paramsList);
      const paramsAddRow = document.createElement('div'); paramsAddRow.className='row'; paramsAddRow.style.gap='6px';
      const newParam = document.createElement('input'); newParam.placeholder='param name'; newParam.style.width='140px';
      const addParamBtn = document.createElement('button'); addParamBtn.className='secondary'; addParamBtn.textContent='Add';
      paramsAddRow.appendChild(newParam); paramsAddRow.appendChild(addParamBtn); rightPane.appendChild(paramsAddRow);

  // Custom node types (registry for this block)
  const ntHead = document.createElement('div'); ntHead.style.fontWeight='600'; ntHead.textContent='Custom Nodes'; ntHead.style.marginTop='10px'; rightPane.appendChild(ntHead);
  const ntList = document.createElement('div'); ntList.style.display='flex'; ntList.style.flexDirection='column'; ntList.style.gap='6px'; ntList.style.margin='6px 0'; rightPane.appendChild(ntList);
  const ntAdd = document.createElement('button'); ntAdd.className='secondary'; ntAdd.textContent='+ Add node type'; rightPane.appendChild(ntAdd);

  const previewHead = document.createElement('div'); previewHead.style.fontWeight='600'; previewHead.textContent='Template preview'; previewHead.style.marginTop='8px'; rightPane.appendChild(previewHead);
      const preview = document.createElement('textarea'); preview.rows=10; preview.style.width='100%'; preview.style.boxSizing='border-box'; rightPane.appendChild(preview);
      const tip = document.createElement('div'); tip.className='muted'; tip.textContent='Placeholders look like {{param}}. Save to set the template.'; tip.style.marginTop='4px'; rightPane.appendChild(tip);

      body.appendChild(palette); body.appendChild(work); body.appendChild(rightPane); overlay.appendChild(body); document.body.appendChild(overlay);

      // Build palette
      const pEmit = document.createElement('button'); pEmit.className='tool'; pEmit.textContent='Emit'; pEmit.style.display='block'; pEmit.style.margin='4px 0';
      const pConvert = document.createElement('button'); pConvert.className='tool'; pConvert.textContent='Convert'; pConvert.style.display='block'; pConvert.style.margin='4px 0';
      const pPressure = document.createElement('button'); pPressure.className='tool'; pPressure.textContent='Pressure'; pPressure.style.display='block'; pPressure.style.margin='4px 0';
      const pScale = document.createElement('button'); pScale.className='tool'; pScale.textContent='Scale'; pScale.style.display='block'; pScale.style.margin='4px 0';
      const pAbsorb = document.createElement('button'); pAbsorb.className='tool'; pAbsorb.textContent='Absorb'; pAbsorb.style.display='block'; pAbsorb.style.margin='4px 0';
      palette.appendChild(pEmit); palette.appendChild(pConvert); palette.appendChild(pPressure); palette.appendChild(pScale); palette.appendChild(pAbsorb);

      // Helpers
      function chemSelect(value){ const sel=document.createElement('select'); sel.style.minWidth='90px'; for (const c of state.chemicals){ const opt=document.createElement('option'); opt.value=c.id; opt.textContent=c.id; if (c.id===value) opt.selected=true; sel.appendChild(opt);} return sel; }
      const FIELDS = {
        emit: [{key:'chem', kind:'chem'},{key:'amount',kind:'number'}],
        convert: [{key:'from',kind:'chem'},{key:'to',kind:'chem'},{key:'rate',kind:'number'}],
        pressure: [{key:'amount',kind:'number'}],
        scale: [{key:'key',kind:'text'},{key:'factor',kind:'number'}],
        absorb: [{key:'key',kind:'text'},{key:'rate',kind:'number'}],
      };
      function defaultsFor(type){
        if (type==='emit') return { chem:{mode:'literal', value:'A'}, amount:{mode:'literal', value:0.05} };
        if (type==='convert') return { from:{mode:'literal', value:'A'}, to:{mode:'literal', value:'B'}, rate:{mode:'literal', value:0.4} };
        if (type==='pressure') return { amount:{mode:'literal', value:0.6} };
        if (type==='scale') return { key:{mode:'literal', value:'nutrient'}, factor:{mode:'literal', value:1.0} };
        if (type==='absorb') return { key:{mode:'literal', value:'toxin'}, rate:{mode:'literal', value:0.4} };
        // For custom nodes, we build defaults from their field kinds
        const def = nodeTypes.find(t=>t.id===type);
        if (def){
          const obj={}; (def.fields||[]).forEach(fd=>{
            if (fd.kind==='chem') obj[fd.key] = { mode:'literal', value:'A' };
            else if (fd.kind==='number') obj[fd.key] = { mode:'literal', value:0 };
            else obj[fd.key] = { mode:'literal', value:'' };
          });
          return obj;
        }
        return {};
      }
      function valStr(f){ return f.mode==='param' ? `{{${f.value}}}` : String(f.value); }
      // Graph state
  let nodeSeq = 0;
  let nodeTypes = Array.isArray(item.nodeTypes) ? JSON.parse(JSON.stringify(item.nodeTypes)) : [];
      let nodes = [];
      let links = [];
      let selectedNodeId = null;
      // For linking, store starting node and output port index
      let linkingFrom = null; // { id, port }

      // Canvas for nodes and links
      const canvas = document.createElement('div'); canvas.style.position='relative'; canvas.style.minHeight='460px'; canvas.style.height='100%'; canvas.style.background=(state.ui.theme==='light'?'#fafafa':'#0c1016'); canvas.style.overflow='auto'; work.appendChild(canvas);
      const svg = document.createElementNS('http://www.w3.org/2000/svg','svg'); svg.setAttribute('width','100%'); svg.setAttribute('height','100%'); svg.style.position='absolute'; svg.style.inset='0'; svg.style.pointerEvents='none'; canvas.appendChild(svg);

      function ensureStart(){ if (!nodes.find(n=>n.type==='start')){ nodes.push({ id: 'n'+(++nodeSeq), type:'start', x: 40, y: 160, fields:{} }); } }
      function addNode(type, x=180, y=120){ const id='n'+(++nodeSeq); nodes.push({ id, type, x, y, fields: defaultsFor(type) }); render(); }
      function nodeById(id){ return nodes.find(n=>n.id===id); }
  function outLinks(id){ return links.filter(l=>l.from===id); }
      function inLinks(id){ return links.filter(l=>l.to===id); }
  function connect(fromId, toId, fromPort=0){ if (fromId===toId) return; if (!nodeById(fromId) || !nodeById(toId)) return; if (links.find(l=>l.from===fromId && l.to===toId && (l.fromPort||0)===(fromPort||0))) return; links.push({ from: fromId, to: toId, fromPort: fromPort||0 }); render(); }
      function removeNode(id){ if (nodeById(id)?.type==='start') return; nodes = nodes.filter(n=>n.id!==id); links = links.filter(l=>l.from!==id && l.to!==id); if (selectedNodeId===id) selectedNodeId=null; render(); }
      function clearIncoming(id){ links = links.filter(l=>l.to!==id); render(); }
      function clearOutgoing(id){ links = links.filter(l=>l.from!==id); render(); }

      function typeConfig(type){
        if (type==='start') return { hasInput:false, outputs:1 };
        if (FIELDS[type]) return { hasInput:true, outputs:1 };
        const t = nodeTypes.find(n=>n.id===type);
        return { hasInput: t?.hasInput!==false, outputs: Math.max(1, parseInt(t?.outputs||1,10)||1) };
      }
      function topoFromStart(){
        const order=[]; const visited=new Set(); ensureStart();
        const start = nodes.find(n=>n.type==='start');
        function walk(n){ if (!n || visited.has(n.id)) return; visited.add(n.id); if (n.type!=='start') order.push(n); const outs = outLinks(n.id).slice().sort((a,b)=> (a.fromPort||0)-(b.fromPort||0) || ((nodeById(a.to)?.x||0) - (nodeById(b.to)?.x||0))).map(l=>nodeById(l.to)).filter(Boolean); outs.forEach(walk); }
        walk(start);
        return order;
      }
      function buildTemplateFromGraph(){
        const seq = topoFromStart();
        const lines=[]; for (const s of seq){ const f=s.fields||{}; if (s.type==='emit') lines.push(`emit ${valStr(f.chem)} ${valStr(f.amount)}`); else if (s.type==='convert') lines.push(`convert ${valStr(f.from)}->${valStr(f.to)} ${valStr(f.rate)}`); else if (s.type==='pressure') lines.push(`pressure ${valStr(f.amount)}`); else if (s.type==='scale') lines.push(`scale ${valStr(f.key)} ${valStr(f.factor)}`); else if (s.type==='absorb') lines.push(`absorb ${valStr(f.key)} ${valStr(f.rate)}`); else { const t=nodeTypes.find(t=>t.id===s.type); if (t && t.template){ const exp = (t.template||'').replace(/\{\{\s*(\w+)\s*\}\}/g, (_,k)=> valStr(f[k]||{mode:'literal', value:''})); exp.split(/\r?\n/).forEach(line=>{ const t=line.trim(); if (t) lines.push(t); }); } } }
        const tmpl = lines.join('\n');
        const used = Array.from(new Set((tmpl.match(/\{\{\s*([A-Za-z_][\w]*)\s*\}\}/g)||[]).map(m=>m.replace(/^\{\{\s*|\s*\}\}$/g,''))));
        params = Array.from(new Set([...(params||[]), ...used]));
        renderParams();
        return tmpl;
      }

      function nodeElement(n){
        const el = document.createElement('div'); el.className='card'; el.style.position='absolute'; el.style.left=n.x+'px'; el.style.top=n.y+'px'; el.style.width='180px'; el.style.padding='8px'; el.style.cursor='default'; el.style.userSelect='none';
        const head=document.createElement('div'); head.className='row'; head.style.justifyContent='space-between';
  const title=document.createElement('div'); title.style.fontWeight='600';
  const baseName = (n.type==='start') ? 'Start' : (nodeTypes.find(x=>x.id===n.type)?.name || n.type.charAt(0).toUpperCase()+n.type.slice(1));
  title.textContent = n.name || baseName;
  head.appendChild(title);
        const btns=document.createElement('div'); btns.style.display='flex'; btns.style.gap='4px';
        if (n.type!=='start'){ const clrIn=document.createElement('button'); clrIn.className='secondary'; clrIn.textContent='⟲'; clrIn.title='Clear incoming'; clrIn.onclick=(e)=>{ e.stopPropagation(); clearIncoming(n.id); }; btns.appendChild(clrIn); const clrOut=document.createElement('button'); clrOut.className='secondary'; clrOut.textContent='⟶'; clrOut.title='Clear outgoing'; clrOut.onclick=(e)=>{ e.stopPropagation(); clearOutgoing(n.id); }; btns.appendChild(clrOut); const del=document.createElement('button'); del.className='secondary'; del.textContent='✕'; del.onclick=(e)=>{ e.stopPropagation(); removeNode(n.id); }; btns.appendChild(del); }
        head.appendChild(btns); el.appendChild(head);

        // Ports
        const cfg = typeConfig(n.type);
        const ports=document.createElement('div'); ports.style.display='flex'; ports.style.justifyContent='space-between'; ports.style.marginTop='6px'; ports.style.alignItems='center';
        // Input port (optional)
        const inWrap=document.createElement('div'); inWrap.style.display='flex'; inWrap.style.gap='4px';
        if (cfg.hasInput){ const inPort=document.createElement('div'); inPort.style.width='12px'; inPort.style.height='12px'; inPort.style.borderRadius='50%'; inPort.style.background='#888'; inPort.style.cursor='crosshair'; inPort.title='Input'; inWrap.appendChild(inPort); inPort.onclick=(e)=>{ e.stopPropagation(); if (linkingFrom){ connect(linkingFrom.id, n.id, linkingFrom.port||0); linkingFrom=null; preview.value=buildTemplateFromGraph(); } }; }
        ports.appendChild(inWrap);
        // Output ports (one or many)
        const outWrap=document.createElement('div'); outWrap.style.display='flex'; outWrap.style.gap='6px';
        const outCount = Math.max(1, cfg.outputs||1);
        for (let pi=0; pi<outCount; pi++){
          const outPort=document.createElement('div'); outPort.style.width='12px'; outPort.style.height='12px'; outPort.style.borderRadius='50%'; outPort.style.background='#888'; outPort.style.cursor='crosshair'; outPort.title='Output '+(pi+1);
          outPort.onclick=(e)=>{ e.stopPropagation(); linkingFrom = { id: n.id, port: pi }; };
          outWrap.appendChild(outPort);
        }
        ports.appendChild(outWrap);
        el.appendChild(ports);

        // Select and inspect
        el.onclick=()=>{ selectedNodeId = n.id; renderInspector(); };

  // Linking handled by port click handlers above

        // Dragging by header
        let drag=false, sx=0, sy=0, ox=0, oy=0;
        head.onmousedown=(e)=>{ drag=true; sx=e.clientX; sy=e.clientY; ox=n.x; oy=n.y; document.body.style.userSelect='none'; };
        window.addEventListener('mousemove', (e)=>{ if (!drag) return; const dx=e.clientX-sx, dy=e.clientY-sy; n.x = Math.max(20, ox+dx); n.y = Math.max(20, oy+dy); el.style.left=n.x+'px'; el.style.top=n.y+'px'; renderLinks(); preview.value=buildTemplateFromGraph(); });
        window.addEventListener('mouseup', ()=>{ if (drag){ drag=false; document.body.style.userSelect=''; } });

        return el;
      }

      function renderLinks(){
        while (svg.firstChild) svg.removeChild(svg.firstChild);
        const rect = canvas.getBoundingClientRect();
        function outAnchor(n, port=0){ const cfg=typeConfig(n.type); const count=Math.max(1, cfg.outputs||1); const spacing=16; const baseX=n.x+180; const baseY=n.y+30; const offset = (-(count-1)/2 + (port||0)) * spacing; return { x: baseX, y: baseY + offset }; }
        function inAnchor(n){ return { x: n.x, y: n.y+30 }; }
        for (const l of links){ const a=nodeById(l.from), b=nodeById(l.to); if (!a||!b) continue; const A=outAnchor(a, l.fromPort||0), B=inAnchor(b); const path=document.createElementNS('http://www.w3.org/2000/svg','path'); const c1x=A.x+50, c1y=A.y, c2x=B.x-50, c2y=B.y; path.setAttribute('d', `M ${A.x} ${A.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${B.x} ${B.y}`); path.setAttribute('stroke', state.ui.theme==='light'?'#222':'#8aa0ff'); path.setAttribute('fill','none'); path.setAttribute('stroke-width','2'); svg.appendChild(path); }
      }

      function renderNodes(){ canvas.querySelectorAll('.node').forEach(n=>n.remove()); while (canvas.firstChild && canvas.firstChild!==svg) canvas.removeChild(canvas.firstChild); canvas.appendChild(svg); for (const n of nodes){ const el=nodeElement(n); el.classList.add('node'); canvas.appendChild(el); } }
      function renderInspector(){
        // Clear previous inspector fields below params
        const old = rightPane.querySelector('#inspector'); if (old) old.remove();
        const wrap=document.createElement('div'); wrap.id='inspector'; wrap.style.marginTop='8px'; rightPane.appendChild(wrap);
        if (!selectedNodeId) { wrap.appendChild(document.createTextNode('Select a node to edit.')); return; }
        const n=nodeById(selectedNodeId); if (!n || n.type==='start'){ wrap.appendChild(document.createTextNode(n? 'Start has no fields.' : 'Select a node to edit.')); return; }
  const head=document.createElement('div'); head.style.fontWeight='600'; head.textContent = `Edit: ${n.name || n.type}`; head.style.marginBottom='6px'; wrap.appendChild(head);
  const nameRow=document.createElement('div'); nameRow.className='row'; nameRow.style.gap='6px'; nameRow.style.marginBottom='6px';
  const nameLabel=document.createElement('span'); nameLabel.className='muted'; nameLabel.textContent='Name';
  const nameInput=document.createElement('input'); nameInput.placeholder='node name'; nameInput.value = n.name||''; nameInput.onchange=(e)=>{ n.name=(e.target.value||'').trim()||null; renderNodes(); };
  nameRow.appendChild(nameLabel); nameRow.appendChild(nameInput); wrap.appendChild(nameRow);
        const ed=document.createElement('div'); ed.style.display='flex'; ed.style.flexDirection='column'; ed.style.gap='8px'; wrap.appendChild(ed);
  const schema = (FIELDS[n.type] || (nodeTypes.find(t=>t.id===n.type)?.fields) || []);
  schema.forEach(fd=>{ if (!n.fields[fd.key]) n.fields[fd.key] = (defaultsFor(n.type)[fd.key] || { mode:'literal', value:'' }); const row=document.createElement('div'); row.style.display='flex'; row.style.gap='8px'; row.style.alignItems='center'; const lab=document.createElement('span'); lab.textContent=fd.key; lab.className='muted'; row.appendChild(lab); const field=n.fields[fd.key]; row.appendChild(modeSelect(field, fd.kind)); ed.appendChild(row); });
      }

      function renderNodeTypes(){
        ntList.innerHTML='';
        nodeTypes.forEach((t, i)=>{
          const card=document.createElement('div'); card.className='card'; card.style.padding='8px';
          const row=document.createElement('div'); row.className='row'; row.style.gap='6px'; row.style.alignItems='center';
          const id=document.createElement('input'); id.placeholder='id'; id.style.width='90px'; id.value=t.id||''; id.onchange=(e)=>{ t.id=(e.target.value||'').trim(); };
          const name=document.createElement('input'); name.placeholder='name'; name.value=t.name||''; name.onchange=(e)=>{ t.name=e.target.value; };
          const hasIn=document.createElement('label'); hasIn.style.display='flex'; hasIn.style.alignItems='center'; hasIn.style.gap='4px'; const hi=document.createElement('input'); hi.type='checkbox'; hi.checked = t.hasInput!==false; hi.onchange=()=>{ t.hasInput = !!hi.checked; }; hasIn.appendChild(hi); hasIn.appendChild(document.createTextNode('input'));
          const outsLbl=document.createElement('span'); outsLbl.className='muted'; outsLbl.textContent='outputs';
          const outs=document.createElement('input'); outs.type='number'; outs.min='1'; outs.max='6'; outs.step='1'; outs.style.width='64px'; outs.value = Math.max(1, parseInt(t.outputs||1,10)||1); outs.onchange=()=>{ t.outputs = Math.max(1, parseInt(outs.value,10)||1); };
          row.appendChild(id); row.appendChild(name); row.appendChild(hasIn); row.appendChild(outsLbl); row.appendChild(outs);
          const del=document.createElement('button'); del.className='secondary'; del.textContent='✕'; del.onclick=()=>{ nodeTypes.splice(i,1); renderNodeTypes(); renderPalette(); };
          row.appendChild(del);
          card.appendChild(row);
          const fieldsWrap=document.createElement('div'); fieldsWrap.style.marginTop='6px';
          const fieldsList=document.createElement('div'); fieldsList.style.display='flex'; fieldsList.style.flexDirection='column'; fieldsList.style.gap='4px'; fieldsWrap.appendChild(fieldsList);
          (t.fields||(t.fields=[])).forEach((fd, j)=>{
            const fr=document.createElement('div'); fr.className='row'; fr.style.gap='6px';
            const key=document.createElement('input'); key.placeholder='field'; key.style.width='90px'; key.value=fd.key||''; key.onchange=(e)=>{ fd.key=(e.target.value||'').trim(); };
            const kind=document.createElement('select'); ['chem','number','text'].forEach(k=>{ const o=document.createElement('option'); o.value=k; o.textContent=k; kind.appendChild(o); }); kind.value=fd.kind||'text'; kind.onchange=()=>{ fd.kind=kind.value; };
            const rm=document.createElement('button'); rm.className='secondary'; rm.textContent='-'; rm.onclick=()=>{ t.fields.splice(j,1); renderNodeTypes(); };
            fr.appendChild(key); fr.appendChild(kind); fr.appendChild(rm); fieldsList.appendChild(fr);
          });
          const addField=document.createElement('button'); addField.className='secondary'; addField.textContent='+ add field'; addField.onclick=()=>{ (t.fields||(t.fields=[])).push({ key:'arg', kind:'text' }); renderNodeTypes(); };
          fieldsWrap.appendChild(addField);
          const tmplLbl=document.createElement('div'); tmplLbl.className='muted'; tmplLbl.textContent='Node Template'; tmplLbl.style.marginTop='6px'; fieldsWrap.appendChild(tmplLbl);
          const tmpl=document.createElement('textarea'); tmpl.rows=3; tmpl.placeholder='emit {{chem}} {{amount}}'; tmpl.value=t.template||''; tmpl.onchange=(e)=>{ t.template=e.target.value; }; fieldsWrap.appendChild(tmpl);
          card.appendChild(fieldsWrap);
          ntList.appendChild(card);
        });
      }

      function renderPalette(){
        // Clear custom node buttons below base ones
        // Find and remove previous custom sections by searching for markers
        const markers = Array.from(palette.querySelectorAll('[data-custom-palette="1"],[data-custom-palette="2"]'));
        markers.forEach(m=>m.remove());
        if (nodeTypes.length){
          const sep=document.createElement('div'); sep.className='muted'; sep.textContent='Custom'; sep.style.margin='6px 0 2px'; sep.setAttribute('data-custom-palette','1'); palette.appendChild(sep);
          nodeTypes.forEach((t, idx)=>{ const btn=document.createElement('button'); btn.className='tool'; btn.textContent=t.name||t.id||('node'+idx); btn.style.display='block'; btn.style.margin='4px 0'; btn.setAttribute('data-custom-palette','2'); btn.onclick=()=>{ addNode(t.id); }; palette.appendChild(btn); });
        }
      }

      function render(){ ensureStart(); renderNodes(); renderLinks(); renderParams(); renderNodeTypes(); renderPalette(); preview.value=buildTemplateFromGraph(); }
      function parseTemplate(tmpl){
        const steps=[]; const lines=(tmpl||'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        const isParam = (s)=>/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.test(s);
        const getParam = (s)=>{ const m=s.match(/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/); return m?m[1]:null; };
        for (const ln of lines){
          if (/^emit\s+/i.test(ln)){
            const m = ln.match(/^emit\s+(\S+)\s+([^\s]+)$/i); if (m){
              const chem = m[1], amount=m[2];
              steps.push({ type:'emit', fields:{ chem: isParam(chem)?{mode:'param', value:getParam(chem)}:{mode:'literal', value:chem}, amount: isParam(amount)?{mode:'param', value:getParam(amount)}:{mode:'literal', value:parseFloat(amount)||0} } });
            }
          } else if (/^convert\s+/i.test(ln)){
            const m = ln.match(/^convert\s+(\S+)->(\S+)\s+([^\s]+)$/i); if (m){
              const f=m[1], t=m[2], r=m[3];
              steps.push({ type:'convert', fields:{ from: isParam(f)?{mode:'param', value:getParam(f)}:{mode:'literal', value:f}, to: isParam(t)?{mode:'param', value:getParam(t)}:{mode:'literal', value:t}, rate: isParam(r)?{mode:'param', value:getParam(r)}:{mode:'literal', value:parseFloat(r)||0} } });
            }
          } else if (/^pressure\s+/i.test(ln)){
            const m = ln.match(/^pressure\s+([^\s]+)$/i); if (m){ const a=m[1]; steps.push({ type:'pressure', fields:{ amount: isParam(a)?{mode:'param', value:getParam(a)}:{mode:'literal', value:parseFloat(a)||0} } }); }
          } else if (/^scale\s+/i.test(ln)){
            const m = ln.match(/^scale\s+(\S+)\s+([^\s]+)$/i); if (m){ const k=m[1], f=m[2]; steps.push({ type:'scale', fields:{ key: isParam(k)?{mode:'param', value:getParam(k)}:{mode:'literal', value:k}, factor: isParam(f)?{mode:'param', value:getParam(f)}:{mode:'literal', value:parseFloat(f)||1} } }); }
          } else if (/^absorb\s+/i.test(ln)){
            const m = ln.match(/^absorb\s+(\S+)\s+([^\s]+)$/i); if (m){ const k=m[1], r=m[2]; steps.push({ type:'absorb', fields:{ key: isParam(k)?{mode:'param', value:getParam(k)}:{mode:'literal', value:k}, rate: isParam(r)?{mode:'param', value:getParam(r)}:{mode:'literal', value:parseFloat(r)||0} } }); }
          }
        }
        return steps;
      }

  // Working state
  let params = Array.isArray(item.params) ? Array.from(new Set(item.params)) : [];
  // Node-based editor does not use old step list UI

      function renderParams(){
        paramsList.innerHTML='';
        params.forEach((p, i)=>{
          const chip = document.createElement('div'); chip.className='badge'; chip.textContent=p; chip.style.cursor='default';
          const del = document.createElement('button'); del.className='secondary'; del.textContent='×'; del.style.marginLeft='4px'; del.onclick=()=>{ const used = (nodes||[]).some(s=>Object.values(s.fields||{}).some(f=>f.mode==='param' && f.value===p)); if (used){ alert('Param is in use. Unbind first.'); return; } params.splice(i,1); renderParams(); render(); };
          const wrap = document.createElement('div'); wrap.style.display='flex'; wrap.style.alignItems='center'; wrap.style.gap='2px'; wrap.appendChild(chip); wrap.appendChild(del);
          paramsList.appendChild(wrap);
        });
      }
      addParamBtn.onclick=()=>{ const name=(newParam.value||'').trim(); if (!name) return; if (!/^[_A-Za-z][_\w]*$/.test(name)){ alert('Invalid param name'); return; } if (params.includes(name)){ alert('Param exists'); return; } params.push(name); newParam.value=''; renderParams(); render(); };

      function modeSelect(field, defKind){
        // Returns a container with mode dropdown and value input/select when literal
        const cont = document.createElement('div'); cont.style.display='flex'; cont.style.gap='6px'; cont.style.alignItems='center';
        const sel = document.createElement('select');
        const optLit = document.createElement('option'); optLit.value='literal'; optLit.textContent='literal'; sel.appendChild(optLit);
        params.forEach(p=>{ const o=document.createElement('option'); o.value='param:'+p; o.textContent=p; sel.appendChild(o); });
        function syncSel(){ sel.value = field.mode==='param' ? ('param:'+field.value) : 'literal'; }
        const valueUI = document.createElement('span');
        function renderValue(){ valueUI.innerHTML='';
          if (field.mode==='param'){ const txt=document.createElement('span'); txt.className='muted'; txt.textContent='→ '+field.value; valueUI.appendChild(txt); return; }
          if (defKind==='chem'){ const ch=chemSelect(field.value||'A'); ch.onchange=(e)=>{ field.value=e.target.value; preview.value=buildTemplateFromGraph(); }; valueUI.appendChild(ch); }
          else if (defKind==='number'){ const inp=document.createElement('input'); inp.type='number'; inp.step='0.05'; inp.value=(field.value??0); inp.onchange=(e)=>{ field.value=parseFloat(e.target.value)||0; preview.value=buildTemplateFromGraph(); }; valueUI.appendChild(inp); }
          else { const inp=document.createElement('input'); inp.value=field.value||''; inp.onchange=(e)=>{ field.value=e.target.value; preview.value=buildTemplateFromGraph(); }; valueUI.appendChild(inp); }
        }
        sel.onchange=()=>{ if (sel.value==='literal'){ field.mode='literal'; if (field.value===undefined){ field.value = defKind==='number'?0:''; } } else { field.mode='param'; field.value = sel.value.slice(6); } renderValue(); preview.value=buildTemplateFromGraph(); };
        syncSel(); renderValue(); cont.appendChild(sel); cont.appendChild(valueUI); return cont;
      }

      pEmit.onclick=()=>addNode('emit');
      pConvert.onclick=()=>addNode('convert');
      pPressure.onclick=()=>addNode('pressure');
      pScale.onclick=()=>addNode('scale');
      pAbsorb.onclick=()=>addNode('absorb');

      // Load existing graph or build from template
      function parseTemplateToGraph(tmpl){
        nodes=[]; links=[]; nodeSeq=0; ensureStart(); let cx=160, cy=140; const start=nodes.find(n=>n.type==='start'); let prevId=start.id; const lines=(tmpl||'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        const isParam=(s)=>/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.test(s); const getParam=(s)=>{ const m=s.match(/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/); return m?m[1]:null; };
        function litOrParam(val, kind){ return isParam(val)?{mode:'param', value:getParam(val)}:{mode:'literal', value: (kind==='number'? parseFloat(val)||0 : val)}; }
        for (const ln of lines){
          if (/^emit\s+/i.test(ln)){ const m = ln.match(/^emit\s+(\S+)\s+([^\s]+)$/i); if (m){ const n={ id:'n'+(++nodeSeq), type:'emit', x:cx, y:cy, fields:{ chem: litOrParam(m[1],'chem'), amount: litOrParam(m[2],'number') } }; nodes.push(n); links.push({ from: prevId, to: n.id }); prevId=n.id; cx+=200; } }
          else if (/^convert\s+/i.test(ln)){ const m=ln.match(/^convert\s+(\S+)->(\S+)\s+([^\s]+)$/i); if (m){ const n={ id:'n'+(++nodeSeq), type:'convert', x:cx, y:cy, fields:{ from: litOrParam(m[1],'chem'), to: litOrParam(m[2],'chem'), rate: litOrParam(m[3],'number') } }; nodes.push(n); links.push({ from: prevId, to: n.id }); prevId=n.id; cx+=200; } }
          else if (/^pressure\s+/i.test(ln)){ const m=ln.match(/^pressure\s+([^\s]+)$/i); if (m){ const n={ id:'n'+(++nodeSeq), type:'pressure', x:cx, y:cy, fields:{ amount: litOrParam(m[1],'number') } }; nodes.push(n); links.push({ from: prevId, to: n.id }); prevId=n.id; cx+=200; } }
          else if (/^scale\s+/i.test(ln)){ const m=ln.match(/^scale\s+(\S+)\s+([^\s]+)$/i); if (m){ const n={ id:'n'+(++nodeSeq), type:'scale', x:cx, y:cy, fields:{ key: litOrParam(m[1],'text'), factor: litOrParam(m[2],'number') } }; nodes.push(n); links.push({ from: prevId, to: n.id }); prevId=n.id; cx+=200; } }
          else if (/^absorb\s+/i.test(ln)){ const m=ln.match(/^absorb\s+(\S+)\s+([^\s]+)$/i); if (m){ const n={ id:'n'+(++nodeSeq), type:'absorb', x:cx, y:cy, fields:{ key: litOrParam(m[1],'text'), rate: litOrParam(m[2],'number') } }; nodes.push(n); links.push({ from: prevId, to: n.id }); prevId=n.id; cx+=200; } }
        }
      }

  // Initialize graph from saved vgraph or template
      if (item.vgraph && Array.isArray(item.vgraph.nodes) && Array.isArray(item.vgraph.links)){
        nodes = JSON.parse(JSON.stringify(item.vgraph.nodes));
        links = JSON.parse(JSON.stringify(item.vgraph.links));
        nodeSeq = nodes.reduce((m,n)=>{ const k=parseInt((n.id||'').replace(/^n/,''),10); return isNaN(k)?m:Math.max(m,k); }, 0);
      } else {
        parseTemplateToGraph(item.template||'');
      }

  render();
  ntAdd.onclick=()=>{ nodeTypes.push({ id:'custom_'+(nodeTypes.length+1), name:'Custom Node', fields:[{key:'arg', kind:'text'}], template:'' }); render(); };

      btnSave.onclick=()=>{
        const tmpl = buildTemplateFromGraph();
        // Final sync: derive params strictly from placeholders used
        const used = Array.from(new Set((tmpl.match(/\{\{\s*([A-Za-z_][\w]*)\s*\}\}/g)||[]).map(m=>m.replace(/^\{\{\s*|\s*\}\}$/g,''))));
        item.params = used;
        item.template = tmpl;
  item.vgraph = { nodes, links };
  item.nodeTypes = nodeTypes;
        if (typeof onSaved==='function') onSaved();
        markDirty();
        overlay.remove();
      };
    }
    function renderNav(){
      nav.innerHTML='';
      nav.appendChild(mkNav('Meta', editMeta));
      nav.appendChild(mkNav('Chemicals', editChemicals));
      nav.appendChild(mkNav('Organ Types', editOrgans));
      nav.appendChild(mkNav('Connectors', editConnectors));
      nav.appendChild(mkNav('Walls', editWalls));
      nav.appendChild(mkNav('Blocks', editBlocks));
      nav.appendChild(mkNav('Scenarios', editScenarios));
      nav.appendChild(mkNav('Aesthetics', editAesthetics));
      editMeta();
    }
    renderNav();
  }

  function exportMod(mod){
    const data = JSON.stringify({ kind:'organism-mod', version:3, ...mod }, null, 2);
    const blob = new Blob([data], { type:'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href=url; a.download=`${(mod.name||'mod').toLowerCase().replace(/[^a-z0-9_-]+/g,'-')}.json`; a.click(); URL.revokeObjectURL(url);
  }
  function importModFile(file){ if (!file) return; const r=new FileReader(); r.onload=()=>{ try{ const mod=JSON.parse(r.result); addModToLibrary(mod); }catch(e){ alert('Invalid mod file'); } }; r.readAsText(file); }
  function addModToLibrary(mod){ state.mods.library.push(mod); applyMod(mod); goToTitleScreen(); }
  function applyMod(mod){
    // Add chemicals (idempotent by id)
    for (const c of (mod.chemicals||[])){
      const sane = validateChemicalFields({ ...c });
      const existing = state.chemicals.find(x=>x.id===sane.id);
      if (!existing) state.chemicals.push({
        id:sane.id,
        name:sane.name||sane.id,
        color:sane.color||'#88ccff',
        tags:sane.tags||[],
        formula:sane.formula,
        composition:sane.composition,
        molarMass:sane.molarMass,
        state:sane.state,
        density:sane.density,
        meltingPoint:sane.meltingPoint,
        boilingPoint:sane.boilingPoint,
        toxicity:sane.toxicity,
        polarity:sane.polarity,
        description:sane.description
      });
      else {
        existing.name = sane.name||existing.name;
        existing.color = sane.color||existing.color;
        existing.tags = Array.isArray(sane.tags)? sane.tags.slice(): existing.tags;
        existing.formula = sane.formula ?? existing.formula;
        existing.composition = sane.composition ?? existing.composition;
        existing.molarMass = sane.molarMass ?? existing.molarMass;
        existing.state = sane.state ?? existing.state;
        existing.density = sane.density ?? existing.density;
        existing.meltingPoint = sane.meltingPoint ?? existing.meltingPoint;
        existing.boilingPoint = sane.boilingPoint ?? existing.boilingPoint;
        existing.toxicity = sane.toxicity ?? existing.toxicity;
        existing.polarity = sane.polarity ?? existing.polarity;
        existing.description = sane.description ?? existing.description;
      }
    }
    // Add/Update organ types (DSL wrapper)
    for (const o of (mod.organTypes||[])){
      const id = o.id || ('custom_' + Math.random().toString(36).slice(2,6));
      const base = { id, name:o.name||id, color:o.color||'#e58eff', desc:o.desc||'Custom from mod', ability: (organ, ctx) => runDSL(o.dsl||'', organ, ctx) };
      const idx = ORGAN_TYPES.findIndex(t=>t.id===id);
      if (idx>=0) ORGAN_TYPES[idx] = base; else ORGAN_TYPES.push(base);
    }
    // Save presets for reference (overwrites snapshot)
    if (Array.isArray(mod.connectors)) state.mods.presets.connectors = JSON.parse(JSON.stringify(mod.connectors));
    if (Array.isArray(mod.walls)) state.mods.presets.walls = JSON.parse(JSON.stringify(mod.walls));
    if (Array.isArray(mod.blocks)) state.mods.presets.blocks = JSON.parse(JSON.stringify(mod.blocks));
  // Register scenarios (simple script hooks)
    for (const s of (mod.scenarios||[])){
      registerScenario(s);
    }
  }
  function runDSL(src, organ, ctx){
    const lines = (src||'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
    // Helpers
    function sumChem(chemId){ let t=0; for (const p of simCtx().incoming(organ.id)){ if (p.chemical.id===chemId) t += p.concentration; } return t; }
    function sumTag(tag){ let t=0; for (const p of simCtx().incoming(organ.id)){ if ((p.chemical.tags||[]).includes(tag)) t += p.concentration; } return t; }
    function doAction(actStr){ const parts = (actStr||'').trim().split(/\s+/); const cmd = (parts[0]||'').toLowerCase(); if (!cmd) return;
      if (cmd==='emit'){ const chem=parts[1]; const amt=parseFloat(parts[2]||'0'); if (chem && amt>0) ctx.emit(organ.id, { chemicalId: chem, concentration: amt }); }
      else if (cmd==='pressure'){ const amt=parseFloat(parts[1]||'0'); if (amt) ctx.addPressure(organ.id, amt); }
      else if (cmd==='absorb'){ const key=parts[1]; const r=Math.max(0, Math.min(1, parseFloat(parts[2]||'0'))); for (const packet of simCtx().incoming(organ.id)){ const byId=packet.chemical.id===key; const byTag=(packet.chemical.tags||[]).includes(key); if (byId||byTag) packet.concentration *= (1-r); } }
      else if (cmd==='convert'){ const map=parts[1]||''; const rate=Math.max(0, Math.min(1, parseFloat(parts[2]||'0'))); const m=map.match(/([^>-]+)->([^>-]+)/); if (m){ const from=m[1].trim(), to=m[2].trim(); for (const packet of simCtx().incoming(organ.id)){ if (packet.chemical.id===from){ const conv=packet.concentration*rate; packet.concentration -= conv; ctx.emit(organ.id, { chemicalId: to, concentration: conv }); } } } }
      else if (cmd==='mix'){ const spec=parts[1]||''; const rate=Math.max(0, Math.min(1, parseFloat(parts[2]||'0'))); const m=spec.match(/([^+]+)\+([^>-]+)->([^>-]+)/); if (m){ const A=m[1].trim(), B=m[2].trim(), C=m[3].trim(); const totalA=sumChem(A), totalB=sumChem(B); const conv=Math.min(totalA, totalB)*rate; if (conv>0){ // reduce proportionally from streams A and B
            let remA=conv, remB=conv; for (const packet of simCtx().incoming(organ.id)){ if (packet.chemical.id===A && totalA>0 && remA>0){ const take = Math.min(remA, conv*(packet.concentration/totalA)); packet.concentration -= take; remA -= take; } }
            for (const packet of simCtx().incoming(organ.id)){ if (packet.chemical.id===B && totalB>0 && remB>0){ const take = Math.min(remB, conv*(packet.concentration/totalB)); packet.concentration -= take; remB -= take; } }
            ctx.emit(organ.id, { chemicalId: C, concentration: conv }); } } }
    }
    // Pre-scan for pulse definition
    let pulseActive=false; let pulseConfigured=false; for (const ln of lines){ if (/^pulse\s+/i.test(ln)){ const m=ln.match(/^pulse\s+(\d+)\s+(\d+)\s*(\d+)?/i); if (m){ pulseConfigured=true; const period=Math.max(1, parseInt(m[1])); const duty=Math.min(period, Math.max(0, parseInt(m[2]))); const offset=parseInt(m[3]||'0'); const t=((state.tick||0)+offset) % period; pulseActive = t < duty; } } }
    for (const ln of lines){
      if (!ln) continue; const parts = ln.split(/\s+/); const cmd=(parts[0]||'').toLowerCase();
      if (cmd==='emit' || cmd==='pressure' || cmd==='scale' || cmd==='absorb' || cmd==='convert' || cmd==='mix'){
        // handle via doAction (scale handled inline)
        if (cmd==='scale'){ const key=parts[1]; const f=parseFloat(parts[2]||'1'); for (const packet of simCtx().incoming(organ.id)){ const byId=packet.chemical.id===key; const byTag=(packet.chemical.tags||[]).includes(key); if (byId||byTag) packet.concentration *= f; } }
        else doAction(ln);
      } else if (cmd==='when'){
        // syntax supported:
        // - when pulse then <action>
        // - when <chem>|tag:<tag> <op> <value> then <action>   (op ∈ >,>=,<,<=,==,!=)
        // - when <chem>|tag:<tag> between <min> <max> then <action>
        // - when random < <p> then <action>   (0..1)
        const mPulse = /^when\s+pulse\s+then\s+(.+)$/i.exec(ln);
        if (mPulse){ if (pulseActive) doAction(mPulse[1]); continue; }
        // random probability gate
        const mRand = /^when\s+random\s*(>=|<=|==|!=|>|<)\s*([^\s]+)\s+then\s+(.+)$/i.exec(ln);
        if (mRand){ const op=mRand[1]; const v=parseFloat(mRand[2]||'0'); const action=mRand[3]; const r=Math.random();
          let ok=false; if (op==='>') ok = r>v; else if (op==='>=') ok=r>=v; else if (op==='<') ok=r<v; else if (op==='<=') ok=r<=v; else if (op==='==') ok=(r===v); else if (op==='!=') ok=(r!==v);
          if (ok) doAction(action); continue; }
        // between range
        const mBetween = /^when\s+(tag:)?([^\s]+)\s+between\s+([^\s]+)\s+([^\s]+)\s+then\s+(.+)$/i.exec(ln);
        if (mBetween){ const isTag=!!mBetween[1]; const key=mBetween[2]; const v1=parseFloat(mBetween[3]||'0'); const v2=parseFloat(mBetween[4]||'0'); const lo=Math.min(v1,v2), hi=Math.max(v1,v2); const action=mBetween[5]; const cur = isTag? sumTag(key) : sumChem(key); if (cur>=lo && cur<=hi) doAction(action); continue; }
        // "when part:<name> do <type> then <action>"
        const mPartDo = /^when\s+part:([^\s]+)\s+do\s+(emit|convert|absorb|pressure)\s+then\s+(.+)$/i.exec(ln);
        if (mPartDo){ const name=mPartDo[1]; const kind=mPartDo[2].toLowerCase(); const action=mPartDo[3];
          const thisName = (organ.label||organ.name||organ.id||'').toString().trim().replace(/\s+/g,'_');
          if (name===thisName){
            // Simple heuristic: if the DSL base lines include this command for this organ, consider condition true.
            // We re-scan lines prefixed for base commands; a more robust approach would pass current behavior context in ctx.
            const hasKind = lines.some(l=> new RegExp('^'+kind+'\b','i').test(l));
            if (hasKind) doAction(action);
          }
          continue;
        }
        // "when part:<name> <op> <val> then <action>"
        const mPart = /^when\s+part:([^\s]+)\s*(>=|<=|==|!=|>|<)\s*([^\s]+)\s+then\s+(.+)$/i.exec(ln);
        if (mPart){ const name=mPart[1]; const op=mPart[2]; const val=parseFloat(mPart[3]||'0'); const action=mPart[4];
          // For now, interpret part name matching this organ's label or id
          const thisName = (organ.label||organ.name||organ.id||'').toString().trim().replace(/\s+/g,'_');
          if (thisName){ const cur = (function(){ let t=0; for (const p of simCtx().incoming(organ.id)){ t += p.concentration; } return t; })();
            if ((name===thisName)){
              let ok=false; if (op==='>') ok = cur>val; else if (op==='>=') ok=cur>=val; else if (op==='<') ok=cur<val; else if (op==='<=') ok=cur<=val; else if (op==='==') ok=(cur===val); else if (op==='!=') ok=(cur!==val);
              if (ok) doAction(action);
            }
          }
          continue;
        }
        // general comparator
        const mCmp = /^when\s+(tag:)?([^\s]+)\s*(>=|<=|==|!=|>|<)\s*([^\s]+)\s+then\s+(.+)$/i.exec(ln);
        if (mCmp){ const isTag=!!mCmp[1]; const key=mCmp[2]; const op=mCmp[3]; const val=parseFloat(mCmp[4]||'0'); const action=mCmp[5]; const cur = isTag? sumTag(key) : sumChem(key);
          let ok=false; if (op==='>') ok = cur>val; else if (op==='>=') ok=cur>=val; else if (op==='<') ok=cur<val; else if (op==='<=') ok=cur<=val; else if (op==='==') ok=(cur===val); else if (op==='!=') ok=(cur!==val);
          if (ok) doAction(action); continue; }
      } else if (cmd==='pulse'){
        // already processed; nothing to do here
      }
    }
  }
  function registerScenario(s){
    // Expose a button on the title list on next rebuild
    const btnId = `btn-scn-${s.id}`;
    const handler = () => startScriptScenario(s);
    // Attach now if title is visible
    setupTitleScreenUI();
    const list = document.getElementById('scenario-list');
    if (list){
      const card = document.createElement('div'); card.className='card'; card.style.padding='10px'; card.style.margin='6px 4px';
      const row = document.createElement('div'); row.className='row'; row.style.justifyContent='space-between';
      const left = document.createElement('div');
      const title = document.createElement('div'); title.textContent = s.name||s.id; title.style.fontWeight='600';
      const sub = document.createElement('div'); sub.className='muted'; sub.textContent = 'From mod';
      left.appendChild(title); left.appendChild(sub);
      const run = document.createElement('button'); run.className='tool'; run.textContent='Start'; run.onclick=handler;
      row.appendChild(left); row.appendChild(run); card.appendChild(row); list.appendChild(card);
    }
  }
  function startScriptScenario(s){
    startScenarioBase(s.name||s.id, { locked:false, mutations:true });
    const code = (s.script||'').toString();
    function fnFrom(pattern){ const m = pattern.exec(code); if (!m) return null; const body = m[1]||''; try { return new Function('api', 'ctx', body); } catch { try { return new Function('api', body); } catch { return null; } } }
    const onStart = fnFrom(/onStart\(\)\s*\{([\s\S]*?)\}/);
    const onStep  = fnFrom(/onStep\(\)\s*\{([\s\S]*?)\}/);
    const onDraw  = fnFrom(/onDraw\(api,\s*ctx\)\s*\{([\s\S]*?)\}/);
    const onHud   = (function(){ const m=/onHud\(api\)\s*\{([\s\S]*?)\}/.exec(code); if (!m) return null; const body=m[1]||''; try { return new Function('api', body); } catch { return null; } })();
  state.scenario = { id: s.id || 'script', name: s.name||s.id, data: JSON.parse(JSON.stringify(s.data||{})), hooks: { onStart, onStep, onDraw, onHud } };
  try{ if (onStart) onStart(makeScenarioAPI()); } catch(e){ console.error('Scenario onStart error', e); }
  }

  function makeScenarioAPI(){
    return {
      addOrgan, addConnector, getOrganById, getChem,
      setAesthetics: (values)=>{ state.world.aesthetics = { ...(state.world.aesthetics||{}), ...(values||{}) }; },
      setBubble: (b)=>{ state.bubble = { ...(state.bubble||{}), ...(b||{}) }; },
      organs: state.organs, connectors: state.connectors, chemicals: state.chemicals,
      state,
      rndId,
  injectChemical,
    };
  }

  // Unified scenario helpers
  function startScenarioBase(name, { locked=true, mutations=true }={}){
    state.world.mode = name; state.world.buildLocked = !!locked; state.world.mutations = { enabled: !!mutations, rate: 1 };
    if (titleScreen) titleScreen.style.display = 'none';
    state.organs = []; state.connectors = []; state.walls = []; state.groups = {}; state.organisms = {};
    state.bodyName = name;
  const pal = themePalette();
  state.bubble = { enabled: true, x: 400, y: 260, radius: 360, chemId: 'A', rate: 0.02, color: pal.bubbleFill, edge: pal.bubbleEdge, edgeWidth: 2 };
    setTool(Tools.SELECT);
  }

  function startDunehopperScenario(){
    startScenarioBase('scenario-rodent', { locked: true, mutations: true });
    seedRodentOrganism({ gender: 'male', name: 'Dunehopper Rodent ♂' });
    state.swarm.enabled = true; if (btnSwarm) btnSwarm.textContent = 'Swarm: On';
    updateInspector(); markDirty();
  }

  // Scenario: Wild Mode — Petri dish with single-celled organisms whose inner world you can open on click
  function startWildMode(){
    startScenarioBase('wild', { locked: true, mutations: true });
    state.bodyName = 'Wild Mode — Petri Dish';
    // Petri dish style bubble
    const pal = themePalette();
    state.bubble = { enabled: true, x: 400, y: 260, radius: 360, chemId: 'A', rate: 0.01, color: pal.bubbleFill, edge: pal.bubbleEdge, edgeWidth: 2 };
    // Minimal movement to keep cells in place
    state.movement.enabled = false;
    // Seed a ring of single cells
  seedWildDish(12);
    // Swarm optional ambience
    state.swarm.enabled = true; if (btnSwarm) btnSwarm.textContent = 'Swarm: On';
    // Scenario state
  state.scenario = { id: 'wild', data: { lastAdaptTick: state.tick, adaptEvery: 120, cellIds: state.organs.filter(o=>o.type==='isolator').map(o=>o.id), maxCells: 60 } };
    setTool(Tools.SELECT);
    updateInspector(); markDirty();
  }

  function seedWildDish(count=12){
    const cx = Math.round((state.bubble?.x||400)/GRID)*GRID;
    const cy = Math.round((state.bubble?.y||260)/GRID)*GRID;
    const ringR = Math.min((state.bubble?.radius||360) - 80, 260);
    for (let i=0;i<count;i++){
      const ang = (i / count) * TAU;
      const x = cx + Math.cos(ang) * ringR;
      const y = cy + Math.sin(ang) * ringR;
      const cell = createOrganDirect('isolator', x, y, (o)=>{ o.name = `Cell ${i+1}`; o.mobile = false; o.size = 1.0; o.props = { ...(o.props||{}), color: randomColor(), wobble: 0.12 }; });
      buildCellInnerWorld(cell);
      // Place into its own system/group
      const gid = rndId('org');
      cell.groupId = gid;
      state.groups[gid] = { name: cell.name, color: randomColor(), speed: 0.2, stamina: 0.9, behavior: 'wander', vx: 0, vy: 0, memberIds: [cell.id], dupCooldown: 0, autoDuplicate: false, ageTicks: 0, nutrientIn: 0, energy: 0, baseColor: null };
    }
  }

  function buildCellInnerWorld(cell){
    // Ensure a tiny inner network inside this cell (isolator)
    if (!cell) return; if (!cell.props) cell.props = defaultPropsFor('isolator');
    const sub = cell.props.subsystem = { organs: [], connectors: [] };
    const addSub = (type, x, y, name, mutate) => { const o={ id:rndId('sub'), type, name:name||'', x, y, props: defaultPropsFor(type), locked: true }; if (mutate) mutate(o); sub.organs.push(o); return o.id; };
    const cx = 0, cy = 0;
    const up = addSub('custom', cx-2*GRID, cy, 'Uptake', (o)=>{ o.props.color='#6ea8fe'; o.props.rules=[{ type:'emit', chemId:'A', amount:0.06 }]; });
  const cyc = addSub('booster', cx, cy, 'Cycler', (o)=>{ o.props.pressure = 0.7; });
    const met = addSub('reactor', cx+2*GRID, cy, 'Metabolism', (o)=>{ o.props.recipe={ from:'A', to:'B', rate:0.35 }; });
    const reg = addSub('filter', cx+2*GRID, cy+2*GRID, 'Regulator', (o)=>{ o.props.attenuation={ toxin:0.3, nutrient:1.0 }; });
    const wast = addSub('sink', cx+4*GRID, cy, 'Waste', (o)=>{ o.props.absorb=0.9; });
  sub.connectors.push({ id:rndId('sconn'), srcId: up, dstId: cyc, type:'canal', props:{enabled:true}, flow:[], pressure:0 });
  sub.connectors.push({ id:rndId('sconn'), srcId: cyc, dstId: met, type:'canal', props:{enabled:true}, flow:[], pressure:0 });
  sub.connectors.push({ id:rndId('sconn'), srcId: met, dstId: reg, type:'canal', props:{enabled:true}, flow:[], pressure:0 });
  sub.connectors.push({ id:rndId('sconn'), srcId: met, dstId: wast, type:'canal', props:{enabled:true}, flow:[], pressure:0 });
  }

  function wildScenarioStep(){
    const sc = state.scenario; if (!sc || sc.id !== 'wild') return;
    const d = sc.data || (sc.data = {});
    const cadence = Math.max(30, d.adaptEvery||120);
    if ((state.tick - (d.lastAdaptTick||0)) < cadence) return;
    d.lastAdaptTick = state.tick;
    // Collect all single cells
    const cells = state.organs.filter(o=>o.type==='isolator'); if (!cells.length) return;
    // 1) Growth and color drift based on recent nutrient intake
    for (const cell of cells){
      const g = (cell.groupId && state.groups[cell.groupId]) ? state.groups[cell.groupId] : null; if (!g) continue;
      // Seed base color once
      if (!g.baseColor){ g.baseColor = (cell.props?.color) || '#6ea8fe'; }
      // Convert accumulated nutrient into energy and clear the window
      const gained = clamp(g.nutrientIn||0, 0, 10);
      g.energy = clamp((g.energy||0) + gained*0.5, 0, 10);
      g.nutrientIn = 0;
      // Size tends toward a target driven by energy
      const targetSize = clamp(0.9 + Math.min(g.energy, 4)*0.15, 0.8, 1.8);
      cell.size = clamp(((cell.size||1)*0.5 + targetSize*0.5), 0.7, 2.0);
      // Wobble hints at shape/softness
      const wob = clamp(0.08 + (cell.size-1)*0.12 + (Math.random()-0.5)*0.02, 0, 0.28);
      cell.props = { ...(cell.props||{}), wobble: wob };
      // Color shifts toward nutrient hue as energy rises
      const t = clamp((cell.size-1)/0.8, 0, 1);
      const newColor = blendHexColors(g.baseColor, '#6ea8fe', t*0.7);
      cell.props.color = newColor;
    }
    // 2) Occasionally mutate some inner worlds
    if (Math.random() < 0.9){ // bias frequent tiny mutations
      const cell = cells[Math.floor(Math.random()*cells.length)];
      mutateInnerWorld(cell);
    }
    // 3) Replicate cells when energetic and room allows
    const cx = state.bubble?.x||400, cy = state.bubble?.y||260, R = state.bubble?.radius||360;
    for (const cell of cells){
      if ((d.cellIds||[]).length >= (d.maxCells||80)) break;
      const g = (cell.groupId && state.groups[cell.groupId]) ? state.groups[cell.groupId] : null; if (!g) continue;
      if ((g.energy||0) > 2.0 && (g.ageTicks||0) > 240){
        // small chance per cadence to duplicate
        if (Math.random() < 0.35){
          // try to place nearby within bubble and not overlapping too much
          let placed = null;
          for (let tries=0; tries<12 && !placed; tries++){
            const ang = Math.random()*TAU; const dist = (organRadius*3) + Math.random()*organRadius*2;
            const nx = cell.x + Math.cos(ang)*dist; const ny = cell.y + Math.sin(ang)*dist;
            const dx = nx - cx, dy = ny - cy; const dcen = Math.hypot(dx,dy);
            if (dcen > R - organRadius*2) continue;
            // avoid being too close to others
            let ok = true; for (const o of state.organs){ const rr = (o.size? o.size:1)*organRadius + (cell.size?cell.size:1)*organRadius + 4; if (Math.hypot(o.x-nx, o.y-ny) < rr){ ok=false; break; } }
            if (!ok) continue;
            const neo = createOrganDirect('isolator', Math.round(nx/GRID)*GRID, Math.round(ny/GRID)*GRID, (o)=>{ o.name = `${cell.name||'Cell'}*`; o.mobile=false; o.size=0.95; o.props = { ...(o.props||{}), color: (cell.props?.color)||randomColor(), wobble: 0.12, subsystem: JSON.parse(JSON.stringify(cell.props?.subsystem||{organs:[],connectors:[]})) }; });
            const gid = rndId('org'); neo.groupId = gid; state.groups[gid] = { name: neo.name, color: g.color, speed: 0.2, stamina: 0.9, behavior: 'wander', vx: 0, vy: 0, memberIds: [neo.id], dupCooldown: 0, autoDuplicate: false, ageTicks: 0, nutrientIn: 0, energy: 0, baseColor: cell.props?.color||g.baseColor };
            (d.cellIds|| (d.cellIds=[])).push(neo.id); placed = neo; g.energy = Math.max(0, g.energy - 1.2);
          }
        }
      }
    }
  }

  function mutateInnerWorld(cell){
    if (!cell?.props?.subsystem) return;
    const sub = cell.props.subsystem;
    // 50%: adjust an existing component
    if (Math.random() < 0.5 && sub.organs.length){
      const o = sub.organs[Math.floor(Math.random()*sub.organs.length)];
      if (o.type==='reactor'){
        const r = o.props?.recipe || { from:'A', to:'B', rate:0.3 }; r.rate = clamp((r.rate||0.3) + (Math.random()-0.5)*0.1, 0, 1); o.props.recipe = r;
      } else if (o.type==='booster'){
        const p = o.props?.pressure ?? 0.6; o.props.pressure = clamp(p + (Math.random()-0.5)*0.2, 0, 2);
      } else if (o.type==='filter'){
        const at = o.props?.attenuation || { toxin:0.4, nutrient:1.0 }; at.toxin = clamp((at.toxin||0.4) + (Math.random()-0.5)*0.1, 0, 1); o.props.attenuation = at;
      } else if (o.type==='custom'){
        const rules = Array.isArray(o.props?.rules) ? o.props.rules : (o.props.rules=[]);
        if (rules.length){ const idx = Math.floor(Math.random()*rules.length); const r = rules[idx]; if (r.type==='emit'){ r.amount = clamp((r.amount||0.1)+(Math.random()-0.5)*0.05, 0, 1); } }
      }
      return;
    }
    // 50%: add a new component and link it
    const ids = sub.organs.map(x=>x.id);
    const anchor = sub.organs.length ? sub.organs[Math.floor(Math.random()*sub.organs.length)] : null;
    // default position around anchor
    const offX = (Math.random()<0.5?-1:1) * (GRID*1.5 + Math.random()*GRID);
    const offY = (Math.random()<0.5?-1:1) * (GRID*1.5 + Math.random()*GRID);
    const types = ['reactor','filter','pump','custom'];
    const t = types[Math.floor(Math.random()*types.length)];
    const neo = { id: rndId('sub'), type: t, name: t.charAt(0).toUpperCase()+t.slice(1), x: (anchor? anchor.x:0)+offX, y:(anchor? anchor.y:0)+offY, props: defaultPropsFor(t), locked: true };
    if (t==='custom'){ neo.props.rules = [{ type:'emit', chemId: Math.random()<0.5?'A':'B', amount: 0.04+Math.random()*0.06 }]; }
    if (t==='reactor'){ neo.props.recipe = { from: Math.random()<0.5?'A':'B', to: Math.random()<0.5?'A':'B', rate: 0.2+Math.random()*0.5 }; }
    if (t==='filter'){ neo.props.attenuation = { toxin: 0.25+Math.random()*0.4, nutrient: 0.9+Math.random()*0.1 }; }
    sub.organs.push(neo);
  if (anchor){ sub.connectors.push({ id:rndId('sconn'), srcId: anchor.id, dstId: neo.id, type:'canal', props:{enabled:true}, flow:[], pressure:0 }); }
  }

  function startEvolutionMode(){
    // Reset to a clean slate and start with a Sexual Reproductive System seed
  state.world.mode = 'evolution';
    state.world.buildLocked = true;
    state.world.mutations = { enabled: true, rate: 1 };
    if (titleScreen) titleScreen.style.display = 'none';
    state.organs = []; state.connectors = []; state.walls = [];
    state.groups = {};
  state.bodyName = 'Evolution Mode';
    // Bubble centered
  const pal = themePalette();
  state.bubble = { enabled: true, x: 400, y: 260, radius: 360, chemId: 'A', rate: 0.02, color: pal.bubbleFill, edge: pal.bubbleEdge, edgeWidth: 2 };
  // Seed a full fictional rodent organism (systems composed of organs) as one group
  seedRodentOrganism({ gender: 'male', name: 'Dunehopper Rodent ♂' });
    // Enable swarm for some stimulus
    state.swarm.enabled = true; if (btnSwarm) btnSwarm.textContent = 'Swarm: On';
    // Lock tool to select; hide build affordances textually
    setTool(Tools.SELECT);
    updateInspector(); markDirty();
  }
  function startCustomMode(){
    // Fully unlocked sandbox with no seed
    state.world.mode = 'custom';
    state.world.buildLocked = false;
    state.world.mutations = { enabled: true, rate: 1 };
    if (titleScreen) titleScreen.style.display = 'none';
    state.organs = []; state.connectors = []; state.walls = [];
  state.groups = {};
  // Preserve all current chemicals (no forced restriction to A/B) for full freedom
  try { if (!state.chemicals || !state.chemicals.length) state.chemicals = JSON.parse(JSON.stringify(DEFAULT_CHEMS)); } catch {}
  try{ if (!state.chemicals.some(c=>c.id=== (tmp?.selectedChemicalId))) tmp.selectedChemicalId = state.chemicals[0]?.id || ''; }catch{}
  // Ambient swarm config for custom mode
  state.swarm.enabled = true;
  // Reset ambient distribution to A and B only
  state.swarm.dist = { A: 1, B: 1 };
  if (typeof state.swarm.density !== 'number') state.swarm.density = 1;
    state.bodyName = 'Custom Mode';
  const pal = themePalette();
  state.bubble = { enabled: true, x: 400, y: 260, radius: 360, chemId: 'A', rate: 0.02, color: pal.bubbleFill, edge: pal.bubbleEdge, edgeWidth: 2 };
    setTool(Tools.SELECT);
    renderPalettes(); updateInspector(); markDirty();
  }

  // Tutorial overlay
  function startTutorial(){
    if (state.ui.tutorial){ endTutorial(); }
    // Hide title/menu so the UI is fully interactive during the tutorial
    if (titleScreen) titleScreen.style.display = 'none';
    // Ensure a predictable tool to begin with
    try { setTool(Tools.SELECT); } catch {}
    // Build a more visual, step-by-step guide with callouts and completion checks
    const steps = [
      { id:'welcome', title:'Welcome', text:'We’ll place an organ, connect it, inject a chemical, run the sim, then try a few advanced tweaks.', callout: { target:'#btn-add-organ', side:'bottom', text:'Place organs here' } },
      { id:'placeOrgan', title:'Place an organ', text:'Click the Organ tool and place a Pump anywhere inside the bubble.', waitFor:'organPlaced', hintTarget:'#btn-add-organ' },
      { id:'connect', title:'Link two organs', text:'Switch to Connect and link the new organ to any other organ.', waitFor:'connectorCreated', callout: { target:'#btn-add-connector', side:'bottom', text:'Connect organs' } },
  { id:'inject', title:'Inject chemical', text:'Switch to Chem and click any organ to inject your selected chemical.', waitFor:'injected', callout: { target:'#btn-add-chemical', side:'bottom', text:'Chem tool' } },
      { id:'run', title:'Run the sim', text:'Press Play and watch packets move. You can adjust speed on the bottom right.', waitFor:'play', callout:{ target:'#btn-play', side:'bottom', text:'Start/stop' } },
      { id:'zoomPan', title:'Zoom & pan', text:'Use the mouse wheel to zoom. Press G for Grab to pan, or hold right-click to pan.', callout:{ target:'#btn-grab', side:'bottom', text:'Grab/Pan (G)' } },
      { id:'signalType', title:'Try a Signal connector', text:'Select a connector, then in the Inspector change its Type to Signal to make packets move faster.', callout:{ target:'#inspector', side:'left', text:'Edit connector type and props here' } },
      { id:'signalProps', title:'Tune signal boost/loss', text:'Adjust Boost and Loss for your Signal connector to see the effect on packet speed/decay.', callout:{ target:'#inspector', side:'left', text:'Signal properties' } },
      { id:'swarm', title:'Ambient nutrients', text:'Toggle the Swarm for extra nutrients floating around the dish.', callout:{ target:'#btn-swarm', side:'bottom', text:'Toggle nutrient swarm' } },
      { id:'speed', title:'Sim speed', text:'Slide the Speed control to run the simulation faster or slower.', callout:{ target:'#speed', side:'top', text:'Adjust sim speed' } },
      { id:'rename', title:'Inspector basics', text:'Select an organ and rename it or change its color in the Inspector.', callout:{ target:'#inspector', side:'left', text:'Rename/color here' } },
      { id:'injectQ', title:'Quick inject', text:'Press Q with an organ selected or hovered to open a quick inject menu.', callout:null },
      { id:'finish', title:'You’re set', text:'Explore scenarios or open the Workshop from the title screen later to create custom blocks and organs.', callout:null },
    ];
    // Overlay + callout elements
    const overlay = document.createElement('div'); overlay.id='tutorial-overlay'; overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background=(state.ui.theme==='light'?'rgba(255,255,255,0.6)':'rgba(10,13,24,0.7)'); overlay.style.zIndex='9999'; overlay.style.pointerEvents='none';
    const card = document.createElement('div'); card.style.position='fixed'; card.style.right='16px'; card.style.bottom='16px'; card.style.maxWidth='420px'; card.style.pointerEvents='auto';
    if (state.ui.theme==='light'){ card.style.background='#ffffff'; card.style.border='1px solid #d8e0ef'; card.style.color='#1d2230'; } else { card.style.background='#12172b'; card.style.border='1px solid #334'; card.style.color='#cfd6f6'; }
    card.style.borderRadius='8px'; card.style.padding='12px'; card.style.boxShadow='0 6px 24px rgba(0,0,0,0.25)';
    card.innerHTML = `<div id="tut-title" style="font-weight:600;margin-bottom:6px"></div><div id="tut-text" style="opacity:.9"></div><div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px"><button id="tut-prev" class="tool">Back</button><button id="tut-next" class="tool">Next</button><button id="tut-end" class="tool">Close</button></div>`;
  const callout = document.createElement('div'); callout.id='tut-callout'; callout.style.position='fixed'; callout.style.pointerEvents='none';
    overlay.appendChild(callout); overlay.appendChild(card); document.body.appendChild(overlay);
    // Helper to place a simple callout near a target element
    function showCallout(targetSel, side, text){ callout.innerHTML=''; if (!targetSel) return; const el = document.querySelector(targetSel); if (!el) return; const r = el.getBoundingClientRect(); const tip = document.createElement('div'); tip.className='card'; tip.style.position='absolute'; tip.style.padding='6px 8px'; tip.style.fontSize='12px'; tip.style.maxWidth='220px'; tip.style.pointerEvents='none'; if (state.ui.theme==='light'){ tip.style.background='#ffffff'; tip.style.border='1px solid #d8e0ef'; tip.style.color='#1d2230'; } else { tip.style.background='#12172b'; tip.style.border='1px solid #334'; tip.style.color='#cfd6f6'; } tip.style.borderRadius='6px'; tip.textContent = text || '';
      const arrow = document.createElement('div'); arrow.style.position='absolute'; arrow.style.width='0'; arrow.style.height='0'; arrow.style.border='6px solid transparent';
      let x=0,y=0; const pad=8; if (side==='bottom'){ x=r.left + r.width/2 - 8; y=r.bottom + pad; arrow.style.borderTopColor = state.ui.theme==='light'?'#d8e0ef':'#334'; arrow.style.top=(y-12)+'px'; arrow.style.left=(r.left+r.width/2-6)+'px'; } else if (side==='top'){ x=r.left + r.width/2 - 8; y=r.top - pad; arrow.style.borderBottomColor = state.ui.theme==='light'?'#d8e0ef':'#334'; arrow.style.top=(y)+'px'; arrow.style.left=(r.left+r.width/2-6)+'px'; }
      tip.style.left=(Math.max(8, Math.min(window.innerWidth-240, x)))+'px'; tip.style.top=(Math.max(8, y))+'px'; callout.appendChild(arrow); callout.appendChild(tip); }
    let idx = 0;
    function render(){ const s=steps[idx]; card.querySelector('#tut-title').textContent=s.title; card.querySelector('#tut-text').textContent=s.text; const c=s.callout; showCallout(c?.target||s.hintTarget, c?.side||'bottom', c?.text||''); }
    // Click highlight installer
    (function installClickFlash(){
      function flash(el){ if (!el) return; el.classList.add('tut-click-flash'); setTimeout(()=> el.classList.remove('tut-click-flash'), 500); }
      const onClick = (e)=>{
        const t = e.target; if (!t) return; if (card.contains(t)) return; // ignore clicks on tutorial card itself
        const ctrl = t.closest && (t.closest('.tool') || t.closest('button') || t.closest('input') || t.closest('select'));
        if (ctrl) flash(ctrl);
      };
      document.addEventListener('click', onClick, true);
      overlay._tutClickDisposer = ()=> document.removeEventListener('click', onClick, true);
    })();
    function next(){ idx = Math.min(steps.length-1, idx+1); render(); }
    function prev(){ idx = Math.max(0, idx-1); render(); }
    function close(){ endTutorial(); }
    card.querySelector('#tut-next').onclick = next; card.querySelector('#tut-prev').onclick = prev; card.querySelector('#tut-end').onclick = close; state.ui.tutorial = { overlay, idx, steps, setIdx: (i)=>{ idx=i; render(); } };
    render();
  }
  function endTutorial(){
    if (state.ui.tutorial){
      try { state.ui.tutorial.overlay._tutClickDisposer && state.ui.tutorial.overlay._tutClickDisposer(); } catch {}
      state.ui.tutorial.overlay.remove();
      state.ui.tutorial = null;
    }
    // Do not force-restore the title menu; keep the user in the interactive view.
  }

  // Tutorial notifier: call when notable actions happen to auto-advance
  function notifyTutorial(event, payload){
    const t = state.ui.tutorial; if (!t) return; const steps = t.steps; const idx = t.idx; const cur = steps[idx]; if (!cur) return;
    function advance(){ const btnNext = document.getElementById('tut-next'); if (btnNext) btnNext.click(); else if (typeof t.setIdx==='function') t.setIdx(Math.min(steps.length-1, idx+1)); }
    if (cur.waitFor==='organPlaced' && event==='organPlaced') return advance();
    if (cur.waitFor==='connectorCreated' && event==='connectorCreated') return advance();
    if ((cur.waitFor==='injected' || cur.waitFor==='didInject') && event==='injected') return advance();
    if (cur.waitFor==='play' && event==='play') return advance();
  }

  // Scenario: Tree growth — build a stationary plant with systems and grow taller based on nutrient intake
  function startTreeScenario(){
    state.world.mode = 'scenario-tree';
    state.world.buildLocked = true;
    state.world.mutations = { enabled: false, rate: 1 };
    if (titleScreen) titleScreen.style.display = 'none';
    state.organs = []; state.connectors = []; state.walls = [];
    state.groups = {};
    state.bodyName = 'Tree Scenario';
    state.bubble = { enabled: true, x: 400, y: 260, radius: 360, chemId: 'A', rate: 0.0, color: '#0e1326', edge: '#446', edgeWidth: 2 };
    state.movement.enabled = false;
    // Ensure needed chemicals exist
    const ensureChem = (id, name, color) => { if (!state.chemicals.some(c=>c.id===id)) state.chemicals.push({ id, name, color, tags:['nutrient'] }); };
    ensureChem('A', 'Nutrient A', '#6ea8fe');
    ensureChem('L', 'Light', '#ffd166');
    // Build the tree group
    const cx = Math.round(state.bubble.x/GRID)*GRID;
    const baseY = Math.round((state.bubble.y + state.bubble.radius - 80)/GRID)*GRID;
    const gid = rndId('org');
    const created = [];
    const markGroup = (o)=>{ o.groupId = gid; o.mobile = false; created.push(o.id); };
    // Root system: emitter (soil uptake) feeding trunk
    const root = createOrganDirect('custom', cx, baseY, (o)=>{ o.name='Roots'; o.props.color='#8b6f4f'; o.props.rules=[{ type:'emit', chemId:'A', amount:0.06 }]; }); markGroup(root);
    // First trunk segment
  const t1 = createOrganDirect('booster', cx, baseY - GRID*2, (o)=>{ o.name='Trunk S1'; o.props.pressure=0.6; }); markGroup(t1);
    createConnectorDirect(root.id, t1.id);
    // Initial leaf (photosynthate source)
    const leaf1 = createOrganDirect('custom', cx + GRID*2, t1.y - GRID, (o)=>{ o.name='Leaf 1'; o.props.color='#4caf50'; o.props.rules=[{ type:'emit', chemId:'A', amount:0.05 }]; }); markGroup(leaf1);
    createConnectorDirect(leaf1.id, t1.id);
    // Support metabolism in trunk
    const trunkReac = createOrganDirect('reactor', cx, t1.y - GRID*2, (o)=>{ o.name='Cambium'; o.props.recipe={ from:'A', to:'B', rate:0.3 }; }); markGroup(trunkReac);
    createConnectorDirect(t1.id, trunkReac.id);
    // Waste pathway
    const xylemSink = createOrganDirect('sink', cx, trunkReac.y - GRID*2, (o)=>{ o.name='Waste Sink'; o.props.absorb=0.9; }); markGroup(xylemSink);
    createConnectorDirect(trunkReac.id, xylemSink.id);
    // Group record
    state.groups[gid] = { name: 'Tree — Dune Willow', color: '#9ec27a', speed: 0, stamina: 1, behavior: 'wander', vx: 0, vy: 0, memberIds: created.slice(), dupCooldown: 0, autoDuplicate: false, ageTicks: 0, nutrientIn: 0, gender: 'hermaphrodite', mateCooldown: 0, autoReproduce: false };
    // Scenario data: track trunk segments for vertical growth
    state.scenario = { id: 'tree', data: { groupId: gid, segments: [t1.id, trunkReac.id], lastCheckTick: state.tick, prevNutrient: 0, maxSegments: 14, side: 1 } };
    state.selection = { type:'organ', id: t1.id };
    renderPalettes(); updateInspector(); markDirty();
  }

  // Scenario: DNA Replication — visualize fork, leading/lagging synthesis
  function startDNAScenario(){
    startScenarioBase('DNA Replication', { locked: true, mutations: false });
    state.movement.enabled = false;
    // Bubble themed subtle
    const pal = themePalette();
    state.bubble = { enabled: true, x: 520, y: 320, radius: 420, chemId: 'A', rate: 0.0, color: pal.bubbleFill, edge: pal.bubbleEdge, edgeWidth: 2 };
    // Ensure DNA chems exist if user purged defaults
    function ensureChem(id, name, color, tags){ if (!state.chemicals.some(c=>c.id===id)) state.chemicals.push({ id, name, color, tags: tags||[] }); }
    ensureChem('dATP','dATP','#ffd166',['nucleotide']);
    ensureChem('dTTP','dTTP','#f94144',['nucleotide']);
    ensureChem('dGTP','dGTP','#577590',['nucleotide']);
    ensureChem('dCTP','dCTP','#43aa8b',['nucleotide']);
    ensureChem('primer','RNA Primer','#90be6d',['primer','signal']);
    // Center fork and assemble protein icons as organs for interaction
    const cx = state.bubble.x, cy = state.bubble.y;
    const helicase = createOrganDirect('helicase', cx-80, cy, (o)=>{ o.name='Helicase'; o.mobile=false; });
    const polLead = createOrganDirect('polymerase', cx+60, cy-40, (o)=>{ o.name='Pol (Leading)'; o.mobile=false; });
    const primase = createOrganDirect('primase', cx-10, cy+60, (o)=>{ o.name='Primase'; o.mobile=false; });
    const ligase = createOrganDirect('ligase', cx+140, cy+80, (o)=>{ o.name='Ligase'; o.mobile=false; });
    // Minimal graph just to keep UI consistent (connect courtesy links)
    createConnectorDirect(helicase.id, polLead.id);
    createConnectorDirect(helicase.id, primase.id);
    createConnectorDirect(primase.id, ligase.id);
    // Scenario state
    const templateLen = 64; // bases per strand
    const bases = ['A','T','G','C'];
    function complement(b){ return b==='A'?'T': b==='T'?'A': b==='G'?'C':'G'; }
    let left = '', right = '';
    for (let i=0;i<templateLen;i++){ const b = bases[Math.floor(Math.random()*bases.length)]; left += b; right += complement(b); }
    state.scenario = {
      id: 'dna',
      data: {
        fork: { x: cx, y: cy },
        progress: 0, // unwinding progress in [0, templateLen]
        speed: 0.6, // bases per second (scaled by sim speed)
        templateLeft: left, // 5'->3' left to right
        templateRight: right,
        leading: '',
        laggingFragments: [], // { start, seq }
        primerEvery: 8, // interval for lagging primers
        lastPrimerPos: -999,
        joinedLagging: '',
      }
    };
    // Select helicase for fun
    state.selection = { type:'organ', id: helicase.id };
    updateInspector(); markDirty();
  }

  function dnaScenarioStep(){
    const sc = state.scenario; if (!sc || sc.id !== 'dna') return;
    const d = sc.data;
    const dt = (state.running? state.speed: 1) * 1/60;
    d.progress = Math.min(d.progress + d.speed*dt, d.templateLeft.length);
    const prog = Math.floor(d.progress);
    // Leading strand extends continuously on rightward-moving fork (assume templateLeft guides it)
    const needLead = prog - d.leading.length;
    if (needLead > 0){
      for (let i=0;i<needLead;i++){
        const tpl = d.templateLeft[d.leading.length] || 'A';
        d.leading += (tpl==='A'?'T': tpl==='T'?'A': tpl==='G'?'C':'G');
      }
    }
    // Lagging strand: create primers at intervals on the other template and fill fragments backward
    const primerSpacing = Math.max(4, d.primerEvery|0);
    if (prog - d.lastPrimerPos >= primerSpacing){
      d.lastPrimerPos = prog;
      d.laggingFragments.push({ start: prog, seq: '' });
    }
    // Extend each open fragment toward decreasing index (simulate Okazaki)
    for (const frag of d.laggingFragments){
      const target = Math.max(0, frag.start - primerSpacing + 1);
      const curIdx = frag.start - frag.seq.length;
      if (curIdx > target){
        // add a base step this tick (speed-capped)
        const tpl = d.templateRight[curIdx-1] || 'A';
        frag.seq += (tpl==='A'?'T': tpl==='T'?'A': tpl==='G'?'C':'G');
      }
    }
    // Ligase joins fully extended, non-overlapping fragments into joinedLagging
    d.laggingFragments = d.laggingFragments.filter(f=>{
      const curIdx = f.start - f.seq.length;
      if (curIdx <= Math.max(0, f.start - primerSpacing + 1)){
        // splice into joined string at correct window
        const end = f.start; const begin = Math.max(0, end - f.seq.length);
        const leftPart = d.joinedLagging.slice(0, begin);
        const rightPart = d.joinedLagging.slice(end);
        // ensure joined has required length
        const targetLen = Math.max(d.joinedLagging.length, end);
        if (d.joinedLagging.length < targetLen){ d.joinedLagging = d.joinedLagging.padEnd(targetLen, ' '); }
        d.joinedLagging = (leftPart + f.seq + rightPart).slice(0, targetLen);
        return false; // remove
      }
      return true;
    });
  }

  function treeScenarioStep(){
    const sc = state.scenario; if (!sc || sc.id !== 'tree') return;
    const d = sc.data || {}; const g = state.groups[d.groupId]; if (!g) return;
    // Periodically check nutrient intake delta to decide growth
    if ((state.tick - (d.lastCheckTick||0)) < 60) return;
    const delta = (g.nutrientIn||0) - (d.prevNutrient||0);
    d.prevNutrient = (g.nutrientIn||0);
    d.lastCheckTick = state.tick;
    if (delta < 0.25) return; // insufficient energy for growth
    if ((d.segments?.length||0) >= (d.maxSegments||12)) return; // reached max height
    // New trunk segment grows upward from current top
    const topId = d.segments[d.segments.length-1]; const top = getOrganById(topId); if (!top) return;
    const nx = top.x; const ny = top.y - GRID*2;
    // Stay within bubble
    const cx = state.bubble?.x||400, cy = state.bubble?.y||260, R = state.bubble?.radius||360;
    const distTop = Math.hypot(nx - cx, ny - cy); if (distTop > R - organRadius*2) return;
  const seg = createOrganDirect('booster', nx, ny, (o)=>{ o.name = `Trunk S${d.segments.length+1}`; o.props.pressure = 0.55; }); seg.groupId = d.groupId; seg.mobile=false; (g.memberIds||[]).push(seg.id); d.segments.push(seg.id);
    createConnectorDirect(top.id, seg.id);
    // Every other segment, add a leaf on alternating sides to inject nutrients
    d.side = -d.side; const side = d.side;
    if ((d.segments.length % 2) === 0){
      const leaf = createOrganDirect('custom', nx + side*GRID*2, ny - GRID, (o)=>{ o.name = `Leaf ${Math.ceil(d.segments.length/2)}`; o.props.color = '#4caf50'; o.props.rules = [{ type:'emit', chemId:'A', amount:0.05 }]; });
      leaf.groupId = d.groupId; leaf.mobile=false; (g.memberIds||[]).push(leaf.id);
      createConnectorDirect(leaf.id, seg.id);
    }
    // Occasionally add a filter to control toxins as tree matures
    if ((d.segments.length % 3) === 0){
      const filt = createOrganDirect('filter', nx, ny - GRID, (o)=>{ o.name = 'Phloem Filter'; o.props.attenuation = { toxin: 0.2, nutrient: 1.0 }; });
      filt.groupId = d.groupId; filt.mobile=false; (g.memberIds||[]).push(filt.id);
      createConnectorDirect(seg.id, filt.id);
    }
  }
  if (btnMovement) btnMovement.onclick = () => { state.movement.enabled = !state.movement.enabled; btnMovement.textContent = `Movement: ${state.movement.enabled ? 'On' : 'Off'}`; };

  // Populate palettes
  function renderPalettes() {
    organList.innerHTML = '';
    const visibleTypes = ORGAN_TYPES.filter(t => t.id !== 'repro' && !t.scenarioOnly);
    if (!visibleTypes.some(t => t.id === tmp.selectedOrganType)){
      tmp.selectedOrganType = visibleTypes[0]?.id || ORGAN_TYPES.find(t=>t.id!=='repro' && !t.scenarioOnly)?.id || ORGAN_TYPES[0].id;
    }
    for (const t of visibleTypes) {
      const d = document.createElement('div');
      d.className = 'item';
      d.innerHTML = `<div class="kv"><span>${t.name}</span><span class="badge" style="border-color:${t.color};color:${t.color}">${t.id}</span></div>`;
  d.title = (t.desc || `${t.name} (${t.id})`);
      d.onclick = () => { setTool(Tools.ORGAN); tmp.selectedOrganType = t.id; };
      organList.appendChild(d);
    }
    chemicalList.innerHTML = '';
    for (const c of state.chemicals) {
      const d = document.createElement('div');
      d.className = 'item';
      d.innerHTML = `<div class="kv"><span>${c.name}</span><span class="badge" style="border-color:${c.color};color:${c.color}">${c.id}</span></div>`;
  const tags = Array.isArray(c.tags) ? c.tags.join(', ') : '';
  d.title = `${c.name} • ${c.id}${tags?` — ${tags}`:''}`;
  // Single-click: open properties inspector and also select + activate Chem tool for injection
  d.onclick = () => { tmp.selectedChemicalId = c.id; setTool(Tools.CHEM); state.selection = { type:'chem', id: c.id }; updateInspector(); };
  // Right-click: quick delete (respect usage checks inside deleteChemical)
  d.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); if (confirm(`Delete chemical ${c.name} (${c.id})?`)) deleteChemical(c.id); };
      chemicalList.appendChild(d);
    }
  // quick add tile
  const addTile = document.createElement('div');
  addTile.className = 'item';
  addTile.style.opacity = '0.85';
  addTile.innerHTML = `<div class="kv"><span>+ New chemical</span><span class="badge">Add</span></div>`;
  addTile.onclick = () => { const nc = addChemical(); state.selection = { type:'chem', id: nc.id }; updateInspector(); };
  chemicalList.appendChild(addTile);
  }

  // Deprecated duplicate add-chemical prompt removed; use palette tile instead
  if (btnNewChemical) btnNewChemical.onclick = null;

  const tmp = { selectedOrganType: (ORGAN_TYPES.find(t=>t.id!=='repro' && !t.scenarioOnly)||ORGAN_TYPES[0]).id, selectedChemicalId: (state.chemicals[0]?.id || '') };
  renderPalettes();

  // ---------- Utility ----------
  const rndId = (p='id') => `${p}_${Math.random().toString(36).slice(2, 8)}`;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const dist2 = (a,b) => (a.x-b.x)**2 + (a.y-b.y)**2;
  // Geometry helper: does a segment AB intersect a circle centered at C with radius r?
  function segIntersectsCircle(ax,ay,bx,by,cx,cy,r){
    // distance from circle center to segment <= r
    const vx = bx-ax, vy = by-ay;
    const wx = cx-ax, wy = cy-ay;
    const c1 = vx*wx + vy*wy;
    let t = 0;
    if (c1 <= 0) t = 0; else {
      const c2 = vx*vx + vy*vy; t = c1 / c2; if (t>1) t = 1; if (t<0) t=0;
    }
    const px = ax + t*vx, py = ay + t*vy;
    const dx = px - cx, dy = py - cy;
    return (dx*dx + dy*dy) <= r*r;
  }
  const nearestPointOnLine = (ax,ay,bx,by,px,py) => {
    const abx = bx-ax, aby = by-ay;
    const t = ((px-ax)*abx + (py-ay)*aby) / (abx*abx + aby*aby);
    return clamp(t, 0, 1);
  };
  function segIntersects(ax,ay,bx,by,cx,cy,dx,dy){
    function orient(px,py,qx,qy,rx,ry){ return Math.sign((qx-px)*(ry-py) - (qy-py)*(rx-px)); }
    const o1 = orient(ax,ay,bx,by,cx,cy);
    const o2 = orient(ax,ay,bx,by,dx,dy);
    const o3 = orient(cx,cy,dx,dy,ax,ay);
    const o4 = orient(cx,cy,dx,dy,bx,by);
    if (o1 === 0 && o2 === 0 && o3 === 0 && o4 === 0){
      // collinear overlap check using bounding boxes
      function between(a,b,c){ return Math.min(a,b) <= c && c <= Math.max(a,b); }
      return (between(ax,bx,cx) || between(ax,bx,dx)) && (between(ay,by,cy) || between(ay,by,dy));
    }
    return (o1!==o2) && (o3!==o4);
  }

  function getOrganById(id){ return state.organs.find(o=>o.id===id); }
  function getChem(id){ return state.chemicals.find(c=>c.id===id); }
  function getGroup(id){ return state.groups?.[id]; }
  function ensureGroup(id){ if (!state.groups[id]) state.groups[id] = { name: `System ${Object.keys(state.groups).length+1}`, color: randomColor(), speed: 1, stamina: 0.8, behavior: 'wander', vx: 0, vy: 0, memberIds: [], dupCooldown: 0, autoDuplicate: false, gender: randomGender(), mateCooldown: 0, autoReproduce: false }; return state.groups[id]; }
  function groupOfOrgan(organ){ return (organ?.groupId && state.groups[organ.groupId]) ? state.groups[organ.groupId] : null; }
  // Group helpers for reproduction/movement
  function centroidOfGroup(g){
    const members = (g?.memberIds||[]).map(getOrganById).filter(Boolean);
    if (!members.length) return { x: state.bubble?.x||400, y: state.bubble?.y||260 };
    let mx=0,my=0; for (const o of members){ mx+=o.x; my+=o.y; }
    return { x: mx/members.length, y: my/members.length };
  }
  function groupHasRepro(g){ return (g?.memberIds||[]).some(id => getOrganById(id)?.type === 'repro'); }

  // Organism helpers
  function getOrganism(id){ return state.organisms?.[id]; }
  function organismOfGroup(gid){
    const g = getGroup(gid); if (!g) return null;
    if (g.organismId && state.organisms[g.organismId]) return state.organisms[g.organismId];
    return null;
  }
  function ensureOrganismForGroup(gid){
    const g = getGroup(gid); if (!g) return null;
    if (g.organismId && state.organisms[g.organismId]) return state.organisms[g.organismId];
    const oid = rndId('orgm');
    // migrate group-level gender/repro fields to organism
    const org = state.organisms[oid] = {
      name: g.name || `Organism ${Object.keys(state.organisms||{}).length+1}`,
      color: g.color || randomColor(),
      speed: g.speed || 1,
      stamina: g.stamina ?? 0.8,
      behavior: g.behavior || 'wander',
      vx: g.vx || 0, vy: g.vy || 0,
      ageTicks: g.ageTicks || 0,
      nutrientIn: g.nutrientIn || 0,
      gender: g.gender || randomGender(),
      mateCooldown: g.mateCooldown || 0,
      autoReproduce: !!g.autoReproduce,
      groupIds: [gid],
    };
    g.organismId = oid;
    return org;
  }
  function organsInOrganism(org){
    const ids = [];
    for (const gid of (org?.groupIds||[])){
      const g = getGroup(gid); if (!g) continue;
      for (const oid of (g.memberIds||[])) ids.push(oid);
    }
    return ids.map(getOrganById).filter(Boolean);
  }
  function centroidOfOrganism(org){
    const members = organsInOrganism(org);
    if (!members.length) return { x: state.bubble?.x||400, y: state.bubble?.y||260 };
    let mx=0,my=0; for (const o of members){ mx+=o.x; my+=o.y; }
    return { x: mx/members.length, y: my/members.length };
  }
  function organismHasRepro(org){
    for (const gid of (org?.groupIds||[])){
      const g = getGroup(gid); if (!g) continue;
      if (groupHasRepro(g)) return true;
    }
    return false;
  }

  // ---------- History (Undo/Redo) ----------
  const history = { undo: [], redo: [], limit: 50, last: null, timer: null, anchor: 0 };
  function materializeRootGraph(){
    let snapshot = serializeGraph(state.organs, state.connectors);
    for (let i = navStack.length - 1; i >= 0; i--){
      const frame = navStack[i];
      const organs = frame.organs.map(o => ({ ...o, props: { ...(o.props||{}) } }));
      const idx = organs.findIndex(o=>o.id===frame.ownerId);
      if (idx >= 0){
        const owner = { ...organs[idx] };
        owner.props = { ...(owner.props||{}), subsystem: snapshot };
        organs[idx] = owner;
      }
      snapshot = { organs, connectors: frame.connectors.slice() };
    }
    return snapshot;
  }
  function snapshotAll(){
    return {
      version: 1,
      bodyName: state.bodyName,
      chemicals: JSON.parse(JSON.stringify(state.chemicals)),
      walls: JSON.parse(JSON.stringify(state.walls)),
      graph: materializeRootGraph(),
    };
  }
  function inflateGraphData(orgs, conns){
    const organs = (orgs||[]).map(o=>{
      const base = { name:'', props:defaultPropsFor(o.type), ...o };
      const sub = o.props?.subsystem;
      let subsystem = null;
      if (sub && (sub.organs || sub.connectors)){
        const inflated = inflateGraphData(sub.organs, sub.connectors);
        subsystem = { organs: inflated.organs, connectors: inflated.connectors };
      }
      base.props = { ...defaultPropsFor(o.type), ...(o.props||{}), subsystem };
      return base;
    });
    const connectors = (conns||[]).map(c=>({ type:'canal', props:{ enabled: true, ...(c?.props||{}) }, flow:[], pressure:0, ...c }));
    return { organs, connectors };
  }
  function applySnapshot(snap){
    const inflated = inflateGraphData(snap.graph.organs, snap.graph.connectors);
    state.organs = inflated.organs;
    state.connectors = inflated.connectors;
    state.bodyName = snap.bodyName;
    state.chemicals = JSON.parse(JSON.stringify(snap.chemicals||[]));
    state.walls = JSON.parse(JSON.stringify(snap.walls||[]));
    navStack.length = 0; state.selection = null;
    updateBreadcrumb(); renderPalettes(); updateInspector();
  }
  function pushHistory(){
    const data = snapshotAll(); const str = JSON.stringify(data);
    if (str === history.last) return;
    history.undo.push(str); if (history.undo.length>history.limit) history.undo.shift();
    history.redo = []; history.last = str;
  }
  function markDirty(){ if (history.timer) clearTimeout(history.timer); history.timer = setTimeout(()=>{ history.timer=null; pushHistory(); }, 250); }
  function undo(){ if (history.undo.length<=Math.max(1, history.anchor)) return; const current = JSON.stringify(snapshotAll()); history.redo.push(current); const str = history.undo.pop(); history.last=str; try{ applySnapshot(JSON.parse(str)); }catch{} }
  function redo(){ if (history.redo.length===0) return; const current = JSON.stringify(snapshotAll()); history.undo.push(current); const str = history.redo.pop(); history.last=str; try{ applySnapshot(JSON.parse(str)); }catch{} }
  function setUndoAnchor(){ history.anchor = history.undo.length; }

  // Rename a chemical ID and update all references across the whole graph (including nested subsystems)
  function renameChemicalId(oldId, newId){
    if (!oldId || !newId || oldId === newId) return;
    if (state.chemicals.some(c=>c.id===newId)) { alert('Chemical ID already exists.'); return; }
    const chem = state.chemicals.find(c=>c.id===oldId); if (!chem) return;
    chem.id = newId;
    // helper to remap arrays of IDs
    const remapList = (arr) => Array.isArray(arr) ? arr.map(x => x===oldId ? newId : x) : arr;
    // recursive traversal
    function visit(orgs, conns){
      for (const c of conns){
        // flows
        if (Array.isArray(c.flow)){
          for (const p of c.flow){ if (p.chemicalId === oldId) p.chemicalId = newId; }
        }
        // connector props (membrane allow ids)
        if (c.type === 'membrane'){
          if (Array.isArray(c.props?.allowChemIds)) c.props.allowChemIds = remapList(c.props.allowChemIds);
        }
      }
      for (const o of orgs){
        if (o.type==='reactor'){
          if (o.props?.recipe){ if (o.props.recipe.from === oldId) o.props.recipe.from = newId; if (o.props.recipe.to === oldId) o.props.recipe.to = newId; }
        }
        if (o.type==='filter'){
          if (Array.isArray(o.props?.allowChemIds)) o.props.allowChemIds = remapList(o.props.allowChemIds);
          if (Array.isArray(o.props?.blockChemIds)) o.props.blockChemIds = remapList(o.props.blockChemIds);
          // remap convertMap keys and values
          if (o.props?.convertMap && typeof o.props.convertMap === 'object'){
            const nm = {};
            for (const [k,v] of Object.entries(o.props.convertMap)){
              const nk = (k===oldId) ? newId : k;
              const nv = (v===oldId) ? newId : v;
              nm[nk] = nv;
            }
            o.props.convertMap = nm;
          }
        }
        if (o.type==='isolator'){
          if (Array.isArray(o.props?.allowChemIds)) o.props.allowChemIds = remapList(o.props.allowChemIds);
        }
        if (o.type==='custom'){
          const rules = Array.isArray(o.props?.rules) ? o.props.rules : [];
          for (const r of rules){ if (r.chemId === oldId) r.chemId = newId; if (r.toChemId === oldId) r.toChemId = newId; }
        }
        if (o.props?.subsystem){ visit(o.props.subsystem.organs||[], o.props.subsystem.connectors||[]); }
      }
    }
    // traverse from outermost layer if available
    const rootOrgs = (navStack.length>0 ? navStack[0].organs : state.organs);
    const rootConns = (navStack.length>0 ? navStack[0].connectors : state.connectors);
    visit(rootOrgs, rootConns);
  // walls/bubbles at root
    if (Array.isArray(state.walls)){
      for (const w of state.walls){
        if (Array.isArray(w.props?.allowChemIds)) w.props.allowChemIds = remapList(w.props.allowChemIds);
        if (typeof w.props?.chemId === 'string' && w.props.chemId === oldId) w.props.chemId = newId;
      }
    }
    // tmp selected id
    if (tmp.selectedChemicalId === oldId) tmp.selectedChemicalId = newId;
    if (state.selection?.type==='chem' && state.selection.id===oldId) state.selection = { type:'chem', id:newId };
  renderPalettes(); updateInspector(); markDirty();
  }

  // Chemical helpers
  function newChemId(){
    const base = 'X';
    const taken = new Set(state.chemicals.map(c=>c.id));
    if (!taken.has(base)) return base;
    let i = 2; while (taken.has(base + i)) i++; return base + i;
  }
  function randomColor(){
    const r = Math.floor(100+Math.random()*140).toString(16).padStart(2,'0');
    const g = Math.floor(100+Math.random()*140).toString(16).padStart(2,'0');
    const b = Math.floor(100+Math.random()*140).toString(16).padStart(2,'0');
    return `#${r}${g}${b}`;
  }
  // Gender and color helpers for reproduction
  function randomGender(){ return Math.random() < 0.5 ? 'male' : 'female'; }

  // Fun name generator for spawned organisms/systems
  function randomCoolName(){
    const prefixes = ['Dune','Star','Lunar','Neon','Echo','Solar','Crystal','Iron','Void','Amber','Azure','Cinder','Nova','Carbon','Quantum','Vapor','Drift','Pulse','Static','Zen'];
    const cores = ['hopper','moth','wisp','sprout','weaver','crawler','runner','glider','serpent','beetle','sylph','shard','petal','ember','crawler','skitter','sentry','sprite','warden','sparrow'];
    const suffixes = ['ling','kin','form','shell','byte','naught','seed','beast','kinet','geist','spore','ling','mite','spark','ling'];
    const a = prefixes[Math.floor(Math.random()*prefixes.length)];
    const b = cores[Math.floor(Math.random()*cores.length)];
    const c = Math.random()<0.6 ? suffixes[Math.floor(Math.random()*suffixes.length)] : '';
    const genderMark = Math.random()<0.25 ? (Math.random()<0.5?' ♂':' ♀') : '';
    return (a + b.charAt(0).toUpperCase() + b.slice(1) + (c?(' ' + c):'')) + genderMark;
  }
  function hexToRgb(hex){ const m = /^#?([0-9a-f]{6})$/i.exec(hex||''); if (!m) return {r:150,g:150,b:150}; const n=parseInt(m[1],16); return { r:(n>>16)&255, g:(n>>8)&255, b:n&255 }; }
  function rgbToHex(r,g,b){ const h = (v)=>Math.max(0,Math.min(255,Math.round(v))).toString(16).padStart(2,'0'); return `#${h(r)}${h(g)}${h(b)}`; }
  function blendHexColors(a,b,t=0.5){ const A=hexToRgb(a), B=hexToRgb(b); return rgbToHex(A.r*(1-t)+B.r*t, A.g*(1-t)+B.g*t, A.b*(1-t)+B.b*t); }
  // Atomic weights (subset; unknown elements assumed 0). Extendable.
  const ATOMIC_WEIGHTS = {
    H:1.008, He:4.0026, Li:6.94, Be:9.0122, B:10.81, C:12.011, N:14.007, O:15.999, F:18.998, Ne:20.180,
    Na:22.990, Mg:24.305, Al:26.982, Si:28.085, P:30.974, S:32.06, Cl:35.45, Ar:39.948,
    K:39.098, Ca:40.078, Sc:44.956, Ti:47.867, V:50.942, Cr:51.996, Mn:54.938, Fe:55.845, Co:58.933, Ni:58.693, Cu:63.546, Zn:65.38,
    Ga:69.723, Ge:72.630, As:74.922, Se:78.971, Br:79.904, Kr:83.798,
    Rb:85.468, Sr:87.62, Y:88.906, Zr:91.224, Nb:92.906, Mo:95.95, Ru:101.07, Rh:102.91, Pd:106.42, Ag:107.87, Cd:112.41,
    In:114.82, Sn:118.71, Sb:121.76, Te:127.60, I:126.90, Xe:131.29
  };
  function parseFormula(formula){
    // Returns composition map {El: count}
    const f = (formula||'').trim(); if (!f) return {};
    let i=0; const n=f.length; const stack=[{}];
    function readNumber(){ let s=''; while(i<n && /[0-9]/.test(f[i])){ s+=f[i++]; } return s?parseInt(s,10):1; }
    function readElement(){ if (i>=n || !/[A-Z]/.test(f[i])) return null; let el=f[i++]; if (i<n && /[a-z]/.test(f[i])) el+=f[i++]; return el; }
    while(i<n){ const ch=f[i];
      if (ch==='('){ i++; stack.push({}); }
      else if (ch===')'){ i++; const mult=readNumber(); const top=stack.pop()||{}; const cur=stack[stack.length-1]; for (const [el,c] of Object.entries(top)){ cur[el]=(cur[el]||0)+c*mult; } }
      else if (/[A-Z]/.test(ch)){ const el=readElement(); const cnt=readNumber(); const cur=stack[stack.length-1]; cur[el]=(cur[el]||0)+cnt; }
      else if (/[\s·\.]/.test(ch)){ i++; } // ignore separators
      else { // unsupported char; skip
        i++;
      }
    }
    return stack[0]||{};
  }
  function computeMolarMass(comp){ let m=0; for (const [el,c] of Object.entries(comp||{})){ const w=ATOMIC_WEIGHTS[el]||0; m += w * (c||0); } return m; }
  // Validation helpers to ensure chemicals/packets never break the sim
  function isFiniteNum(v){ return typeof v==='number' && isFinite(v); }
  function cleanNumber(v, def=undefined){ const n = Number(v); return isFinite(n) ? n : def; }
  function isHex6(s){ return typeof s==='string' && /^#?[0-9a-fA-F]{6}$/.test(s); }
  function normalizeHex6(s){ if (!isHex6(s)) return randomColor(); return s[0]==='#'? s : ('#'+s); }
  function validateChemicalFields(obj){
    const c = obj || {};
    // id and name
    if (typeof c.id !== 'string' || !c.id.trim()) c.id = newChemId();
    if (typeof c.name !== 'string' || !c.name.trim()) c.name = `Chem ${c.id}`;
    // color
    c.color = normalizeHex6(c.color||'#88ccff');
    // tags
    if (!Array.isArray(c.tags)) c.tags = [];
    c.tags = c.tags.filter(t=> typeof t==='string' && t.trim()).map(t=>t.trim());
    // formula/composition
    if (typeof c.formula === 'string' && c.formula.trim()){
      c.composition = parseFormula(c.formula);
    }
    if (c.composition && typeof c.composition==='object'){
      // remove zero/negative or non-numeric
      const cleaned = {}; for (const [el,val] of Object.entries(c.composition)){
        const n = Math.max(0, Math.floor(Number(val)||0)); if (n>0) cleaned[el]=n;
      }
      c.composition = cleaned;
    } else { c.composition = undefined; }
    // molar mass
    if (c.composition){ c.molarMass = computeMolarMass(c.composition); }
    c.molarMass = isFiniteNum(c.molarMass) ? c.molarMass : undefined;
    // physical/behavioral
    if (c.state && !['solid','liquid','gas'].includes(c.state)) delete c.state;
    c.density = cleanNumber(c.density);
    c.meltingPoint = cleanNumber(c.meltingPoint);
    c.boilingPoint = cleanNumber(c.boilingPoint);
    c.toxicity = cleanNumber(c.toxicity);
    if (isFiniteNum(c.toxicity)) c.toxicity = Math.max(0, Math.min(3, c.toxicity)); else c.toxicity = undefined;
    if (c.polarity && !['polar','nonpolar'].includes(c.polarity)) delete c.polarity;
    if (typeof c.description !== 'string') c.description = undefined;
    return c;
  }
  function validateChemical(c){
    // Mutate in place for state chemicals; ensure uniqueness of id is handled by caller
    return validateChemicalFields(c);
  }
  function fallbackChemId(){ return state.chemicals[0]?.id || null; }
  function sanitizePacketSpec(spec){
    const fb = fallbackChemId();
    let cid = (typeof spec.chemicalId==='string' && getChem(spec.chemicalId)) ? spec.chemicalId : fb;
    const conc = cleanNumber(spec.concentration, 0);
    if (!cid || !(conc>0)) return null;
    return { chemicalId: cid, concentration: conc };
  }
  function addChemical(partial){
    const id = (partial?.id && !state.chemicals.some(c=>c.id===partial.id)) ? partial.id : newChemId();
    const base = partial||{};
    const composition = base.composition || (base.formula ? parseFormula(base.formula) : undefined);
    const molarMass = base.molarMass != null ? Number(base.molarMass) : (composition ? computeMolarMass(composition) : undefined);
    const chem = {
      id,
      name: base.name || `Chem ${id}`,
      color: base.color || randomColor(),
      tags: Array.isArray(base.tags)? [...base.tags] : [],
      // Detailed properties (optional)
      formula: base.formula || undefined,
      composition: composition || undefined,
      molarMass: molarMass || undefined,
      state: base.state || undefined, // 'solid'|'liquid'|'gas'
      density: base.density != null ? Number(base.density) : undefined, // g/cm3
      meltingPoint: base.meltingPoint != null ? Number(base.meltingPoint) : undefined, // °C
      boilingPoint: base.boilingPoint != null ? Number(base.boilingPoint) : undefined, // °C
      toxicity: base.toxicity != null ? Number(base.toxicity) : undefined, // 0..3
      polarity: base.polarity || undefined, // 'nonpolar'|'polar'
      description: base.description || undefined
    };
    validateChemical(chem);
    state.chemicals.push(chem);
    renderPalettes();
    return chem;
  }
  function duplicateChemical(id){ const c = getChem(id); if (!c) return null; return addChemical({ name: c.name + ' Copy', color: c.color, tags: c.tags }); }
  function findChemicalUsage(targetId){
    let count = 0;
    const countList = (arr)=>{ if (!Array.isArray(arr)) return; for (const x of arr){ if (x===targetId) count++; } };
    function visit(orgs, conns){
      for (const c of conns){
        if (Array.isArray(c.flow)) for (const p of c.flow){ if (p.chemicalId===targetId) count++; }
        if (c.type==='membrane') countList(c.props?.allowChemIds);
      }
      for (const o of orgs){
        if (o.type==='reactor' && o.props?.recipe){ if (o.props.recipe.from===targetId) count++; if (o.props.recipe.to===targetId) count++; }
        if (o.type==='filter'){
          countList(o.props?.allowChemIds); countList(o.props?.blockChemIds);
          if (o.props?.convertMap && typeof o.props.convertMap === 'object'){
            for (const [k,v] of Object.entries(o.props.convertMap)){
              if (k===targetId) count++;
              if (v===targetId) count++;
            }
          }
        }
        if (o.type==='isolator'){ countList(o.props?.allowChemIds); }
        if (o.type==='custom' && Array.isArray(o.props?.rules)) for (const r of o.props.rules){ if (r.chemId===targetId) count++; if (r.toChemId===targetId) count++; }
        if (o.props?.subsystem) visit(o.props.subsystem.organs||[], o.props.subsystem.connectors||[]);
      }
    }
    const rootOrgs = (navStack.length>0 ? navStack[0].organs : state.organs);
    const rootConns = (navStack.length>0 ? navStack[0].connectors : state.connectors);
    visit(rootOrgs, rootConns);
    if (Array.isArray(state.walls)){
      for (const w of state.walls){
        countList(w.props?.allowChemIds);
        if (typeof w.props?.chemId === 'string' && w.props.chemId === targetId) count++;
      }
    }
    return count;
  }
  function deleteChemical(id){
    const usage = findChemicalUsage(id);
    if (usage>0){ alert(`Cannot delete. This chemical is referenced ${usage} time(s). Remove references first.`); return false; }
    const idx = state.chemicals.findIndex(c=>c.id===id);
    if (idx>=0) state.chemicals.splice(idx,1);
  if (tmp.selectedChemicalId===id) tmp.selectedChemicalId = state.chemicals[0]?.id || '';
    if (state.selection?.type==='chem' && state.selection.id===id) state.selection = null;
    renderPalettes(); updateInspector();
    return true;
  }

  // ---------- Editor interactions ----------
  let camera = { x: 0, y: 0, zoom: 1 };
  let mouse = { x:0, y:0, worldX:0, worldY:0, down:false, drag:false, lastX:0, lastY:0 };
  let drag = { type:null, id:null, dx:0, dy:0 };
  let marquee = null; // {x1,y1,x2,y2}

  canvas.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    // Convert from CSS pixels to canvas pixel coordinates (DPR-aware)
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const localCssX = e.clientX - rect.left;
    const localCssY = e.clientY - rect.top;
    mouse.x = localCssX * scaleX;
    mouse.y = localCssY * scaleY;
    const zx = (mouse.x) / camera.zoom + camera.x;
    const zy = (mouse.y) / camera.zoom + camera.y;
    mouse.worldX = zx; mouse.worldY = zy;

    if (mouse.down && drag.type === 'pan'){
      camera.x = drag.startX - (mouse.x - drag.lastX) / camera.zoom;
      camera.y = drag.startY - (mouse.y - drag.lastY) / camera.zoom;
    }

  // Update marquee if active
  if (mouse.down && marquee){ marquee.x2 = mouse.worldX; marquee.y2 = mouse.worldY; }

    if (mouse.down && drag.type === 'organ'){
      const o = getOrganById(drag.id);
      if (o){ o.x = Math.round(zx/GRID)*GRID + drag.dx; o.y = Math.round(zy/GRID)*GRID + drag.dy; }
    }

  // Cursor logic confined strictly to canvas interactive region
  // Determine if inside drawable area (use CSS pixel space for hit with DOM bounds)
  const inside = localCssX >= 0 && localCssY >= 0 && localCssX <= rect.width && localCssY <= rect.height;
    let desiredCursor = 'default';
    if (inside){
      // Panning / grab tool
      if (drag.type === 'pan' && mouse.down){ desiredCursor = 'grabbing'; }
      else if (drag.type === 'pan'){ desiredCursor = 'grab'; }
      else if (state.tools?.current === Tools.GRAB){ desiredCursor = mouse.down ? 'grabbing' : 'grab'; }
      else if (state.tools?.current === Tools.BUILD){ desiredCursor = 'crosshair'; }
      else if (state.tools?.current === Tools.CHEM){ desiredCursor = 'cell'; }
      else if (state.tools?.current === Tools.SELECT){
        const hit = pick(mouse.worldX, mouse.worldY);
        if (hit){
          if (hit.type === 'organ') desiredCursor = 'pointer';
          else if (hit.type === 'connector') desiredCursor = 'pointer';
        }
      }
      if (drag.type === 'organ') desiredCursor = 'move';
    }
    // Apply only if changed to avoid unnecessary style recalcs
    if (canvas.style.cursor !== desiredCursor) canvas.style.cursor = desiredCursor;
  });
  canvas.addEventListener('mouseleave', ()=>{ canvas.style.cursor='default'; hover={ type:null, id:null }; });

  canvas.addEventListener('mousedown', (e) => {
    // Recompute scaled mouse coords at press to avoid any stale values
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const localCssX = e.clientX - rect.left;
    const localCssY = e.clientY - rect.top;
    mouse.x = localCssX * scaleX;
    mouse.y = localCssY * scaleY;
    const zx = (mouse.x) / camera.zoom + camera.x;
    const zy = (mouse.y) / camera.zoom + camera.y;
    mouse.worldX = zx; mouse.worldY = zy;
    mouse.down = true; mouse.drag = false; drag = { type:null, id:null, dx:0, dy:0, lastX:mouse.x, lastY:mouse.y };
    drag.lastX = mouse.x; drag.lastY = mouse.y;

    // Right-click or middle-click to pan
  if ((e.button === 1 || e.button === 2) && state.tools.current !== Tools.CHEM){
      drag.type = 'pan'; drag.startX = camera.x; drag.startY = camera.y; return;
    }
    // Left-click panning when Grab tool active
    if (state.tools.current === Tools.GRAB){
      drag.type = 'pan'; drag.startX = camera.x; drag.startY = camera.y; return;
    }

    const hit = pick(mouse.worldX, mouse.worldY);
  if (state.tools.current === Tools.SELECT){
      if (hit){
        // In Wild Mode: single-click a cell (organ) to open its inner world immediately
        if (state.world?.mode === 'wild' && hit.type==='organ'){
          const o = getOrganById(hit.id); if (o) enterOrgan(o); return;
        }
        // If clicking an organ, optionally select its organism for easier access
        if (hit.type==='organ'){
          const o = getOrganById(hit.id);
          const g = o?.groupId && state.groups[o.groupId];
          const org = g ? ensureOrganismForGroup(o.groupId) : null;
          if (org && (e.shiftKey || !e.altKey)){
            state.selection = { type:'organism', id: g.organismId };
            updateInspector();
            return;
          }
          state.selection = hit; updateInspector();
          drag.type='organ'; drag.id=hit.id; const dx=o.x-Math.round(mouse.worldX/GRID)*GRID; const dy=o.y-Math.round(mouse.worldY/GRID)*GRID; drag.dx=dx; drag.dy=dy;
        } else {
          state.selection = hit; updateInspector();
        }
      } else {
    // begin marquee selection
    marquee = { x1: mouse.worldX, y1: mouse.worldY, x2: mouse.worldX, y2: mouse.worldY };
    state.selection = null; updateInspector();
      }
    }
    else if (state.tools.current === Tools.ERASE){
  if (hit){ state.selection = hit; updateInspector(); delSelection(); }
    }
    else if (state.tools.current === Tools.ORGAN){
    if (state.world.buildLocked){ status.textContent='Build locked in this mode.'; return; }
    const type = tmp.selectedOrganType;
    addOrgan(type, Math.round(mouse.worldX/GRID)*GRID, Math.round(mouse.worldY/GRID)*GRID);
    }
    else if (state.tools.current === Tools.CONNECT){
      if (!state.pendingConnect.fromId){
        if (hit && hit.type==='organ'){
          state.pendingConnect.fromId = hit.id;
          status.textContent = 'Now click another organ to complete the link.';
        } else {
          status.textContent = 'Click an organ to start a connection.';
        }
      } else {
        if (state.world.buildLocked){ status.textContent='Build locked in this mode.'; state.pendingConnect.fromId=null; return; }
        if (!hit || hit.type!=='organ'){
          status.textContent = 'Click a second organ to complete the connection or press Esc to cancel.';
          return;
        }
        if (hit.id === state.pendingConnect.fromId){
          status.textContent = 'Pick a different organ to connect to.';
          return;
        }
        addConnector(state.pendingConnect.fromId, hit.id);
        state.pendingConnect.fromId = null;
      }
    }
    else if (state.tools.current === Tools.WALL){
      // click two points in world space
  if (state.world.buildLocked){ status.textContent='Build locked in this mode.'; return; }
  if (!state.pendingWall.from){
        state.pendingWall.from = { x: Math.round(mouse.worldX/GRID)*GRID, y: Math.round(mouse.worldY/GRID)*GRID };
      } else {
        const a = state.pendingWall.from;
        const b = { x: Math.round(mouse.worldX/GRID)*GRID, y: Math.round(mouse.worldY/GRID)*GRID };
        addWall(a, b);
        state.pendingWall.from = null;
      }
    }
    else if (state.tools.current === Tools.CHEM){
      // Friendly guard: no chemicals defined yet
      if (!Array.isArray(state.chemicals) || state.chemicals.length === 0){
        status.textContent = 'No chemicals yet. Click "+ Add chemical" to create one.';
        return;
      }
      // Guard: no selection made in palette
      if (!tmp.selectedChemicalId || !getChem(tmp.selectedChemicalId)){
        status.textContent = 'Pick a chemical in the palette before injecting.';
        return;
      }
      if (e.button === 2){ // right click opens popover
        if (hit && hit.type==='organ') showInjectPopover(getOrganById(hit.id));
        return;
      } else if (hit && hit.type==='organ'){
        injectChemical(hit.id, tmp.selectedChemicalId, 1.0);
      }
    }
  });

  window.addEventListener('mouseup', () => { mouse.down=false; drag={type:null,id:null}; });
  window.addEventListener('mouseup', () => {
    if (marquee){
      // Normalize box
      const x1 = Math.min(marquee.x1, marquee.x2), x2 = Math.max(marquee.x1, marquee.x2);
      const y1 = Math.min(marquee.y1, marquee.y2), y2 = Math.max(marquee.y1, marquee.y2);
      // Collect groups covered by the box
      const coveredGroups = new Set();
      for (const [gid, g] of Object.entries(state.groups||{})){
        const members = (g.memberIds||[]).map(getOrganById).filter(Boolean);
        if (!members.length) continue;
        let insideCount = 0;
        for (const o of members){ if (o.x >= x1 && o.x <= x2 && o.y >= y1 && o.y <= y2) insideCount++; }
        const ratio = insideCount / members.length;
        if (insideCount > 0 && (ratio >= 0.4 || insideCount >= 2)) coveredGroups.add(gid);
      }
      // Map to organisms
      let selectedOrg = null;
      for (const [oid, org] of Object.entries(state.organisms||{})){
        const match = (org.groupIds||[]).some(gid => coveredGroups.has(gid));
        if (match){ selectedOrg = oid; break; }
      }
      if (selectedOrg){
        state.selection = { type: 'organism', id: selectedOrg }; updateInspector();
      } else {
        // Fallback: pick first covered group → its organism; or any organ in the box
        const firstGroup = coveredGroups.values().next().value;
        if (firstGroup){
          const org = ensureOrganismForGroup(firstGroup);
          if (org){ state.selection = { type:'organism', id: Object.keys(state.organisms).find(k=>state.organisms[k]===org) }; updateInspector(); }
        } else {
          const hitOrg = state.organs.find(o => o.x >= x1 && o.x <= x2 && o.y >= y1 && o.y <= y2);
          if (hitOrg){ state.selection = { type:'organ', id: hitOrg.id }; updateInspector(); }
        }
      }
      marquee = null;
    }
  });
  // Prevent page/OS zooming when Ctrl/Cmd+Wheel and keep zoom scoped to canvas only
  window.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey){ e.preventDefault(); }
  }, { passive: false });

  canvas.addEventListener('wheel', (e) => {
    // Only handle zooming when the wheel happens over the canvas
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const localCssX = e.clientX - rect.left;
    const localCssY = e.clientY - rect.top;
    mouse.x = localCssX * scaleX;
    mouse.y = localCssY * scaleY;
    const prev = camera.zoom;
    const delta = clamp(e.deltaY > 0 ? -0.1 : 0.1, -0.4, 0.4);
    const nz = clamp(prev * (1 + delta), 0.3, 4);
    // zoom to cursor
    const wx = (mouse.x)/prev + camera.x; const wy = (mouse.y)/prev + camera.y;
    camera.zoom = nz;
    camera.x = wx - (mouse.x)/nz; camera.y = wy - (mouse.y)/nz;
    // Stop propagation so sidebars don’t receive wheel and "zoom" visually
    e.preventDefault();
    e.stopPropagation();
  }, { passive: false });
  // prevent default context menu for nicer panning UX
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('dblclick', (e) => {
    const hit = pick(mouse.worldX, mouse.worldY);
    if (hit && hit.type==='organ') enterOrgan(getOrganById(hit.id));
    else if (hit && hit.type==='wall'){
      const w = state.walls.find(x=>x.id===hit.id);
      if (w){ w.props.open = !w.props.open; updateInspector(); }
    }
  });

  window.addEventListener('keydown', (e) => {
  // Ignore destructive/global shortcuts when typing in inputs/textareas/contentEditable
  const tgt = e.target;
  const tag = tgt && tgt.tagName ? tgt.tagName.toUpperCase() : '';
  const isEditable = (
    tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (tgt && tgt.isContentEditable)
  );
  if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); undo(); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.shiftKey && (e.key==='Z'||e.key==='z')))) { e.preventDefault(); redo(); return; }
  if (e.key === ' ') { if (isEditable) return; e.preventDefault(); btnPlay.click(); }
  if (e.key === 'v' || e.key === 'V') setTool(Tools.SELECT);
  if (e.key === 'g' || e.key === 'G') setTool(Tools.GRAB);
  if (e.key === 'e' || e.key === 'E') setTool(Tools.ERASE);
    if (e.key === 'o' || e.key === 'O') setTool(Tools.ORGAN);
    if (e.key === 'c' || e.key === 'C') setTool(Tools.CONNECT);
  if (e.key === 'i' || e.key === 'I') setTool(Tools.CHEM);
  if (e.key === 'w' || e.key === 'W') setTool(Tools.WALL);
  if ((e.ctrlKey || e.metaKey) && (e.key==='n' || e.key==='N')) { e.preventDefault(); openTemplateGallery(); }
  if ((e.ctrlKey || e.metaKey) && (e.key==='d' || e.key==='D')) { e.preventDefault(); openDesigner(); }
  if (e.key === 'm' || e.key === 'M') { state.movement.enabled = !state.movement.enabled; if (btnMovement) btnMovement.textContent = `Movement: ${state.movement.enabled ? 'On' : 'Off'}`; }
  if (e.key === 'Escape') { if (state.pendingWall.from) state.pendingWall.from = null; else leaveOrgan(); }
    if (e.key === 'Enter' && state.selection?.type==='wall'){
      const w = state.walls.find(x=>x.id===state.selection.id); if (w){ w.props.open = !w.props.open; updateInspector(); }
    }
  // Delete selection via keyboard in any tool
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (isEditable) return; // let inputs/textareas handle text deletion
    e.preventDefault();
    delSelection();
  }
    if (e.key === '.') step();
    if (e.key === 'q' || e.key === 'Q'){
      // quick inject popover for selected or hovered organ
      const target = (state.selection?.type==='organ') ? getOrganById(state.selection.id) : (hover?.type==='organ' ? getOrganById(hover.id) : null);
      if (target) showInjectPopover(target);
    }
  });

  function pick(x, y){
    // Use current organ/context (respect nested navigation if implemented)
    const orgs = navStack.length>0 ? navStack[navStack.length-1].organs : state.organs;
    // organs first (iterate front-to-back visual order: assume later entries drawn on top)
    for (let i=orgs.length-1; i>=0; i--){
      const o = orgs[i];
      const baseR = Math.max(6, organRadius * (o.size || 1));
      let hit = false;
      if (Array.isArray(o.points) && o.points.length>=3){
        // Polygon hit test (points are local or absolute? assume absolute world coords)
        let inside=false; const pts=o.points; for (let j=0,k=pts.length-1;j<pts.length;k=j++){
          const a=pts[j], b=pts[k];
          const xi=a.x, yi=a.y, xj=b.x, yj=b.y;
          const intersect = ((yi>y)!=(yj>y)) && (x < (xj-xi)*(y-yi)/((yj-yi)||1e-9) + xi);
          if (intersect) inside=!inside;
        }
        if (inside) hit=true; else {
          // allow small tolerance around polygon by distance to centroid
          if (Math.hypot(x-o.x, y-o.y) <= baseR+8) hit=true;
        }
      } else {
        if (Math.hypot(x-o.x, y-o.y) <= baseR + 12) hit=true;
      }
      if (hit) return { type:'organ', id:o.id };
    }
    // connectors
    for (const c of state.connectors){
      if (!c) continue;
      const a = getOrganById(c.srcId||c.a), b = getOrganById(c.dstId||c.b);
      if (!a||!b) continue;
      const t = nearestPointOnLine(a.x,a.y,b.x,b.y,x,y);
      const nx = a.x + (b.x-a.x)*t, ny = a.y + (b.y-a.y)*t;
    const d = Math.hypot(x-nx, y-ny);
  if (d < 18) return { type:'conn', id:c.id };
    }
    // walls
    for (const w of state.walls){
  const d = Math.hypot(x - (w.x||0), y - (w.y||0));
  const r = (w.r||0);
  // Allow selecting a wall by clicking near the ring OR anywhere inside the circle
  if (d <= r || Math.abs(d - r) < 14) return { type:'wall', id:w.id };
    }
    return null;
  }

  // --- Hover debug overlay ---
  let debugHover = false;
  window.addEventListener('keydown', (e)=>{ if((e.key==='h'||e.key==='H') && e.altKey){ debugHover=!debugHover; }});

  function addOrgan(type, x, y){
  if (state.world.buildLocked){ status.textContent='Build locked in this mode.'; return; }
    const t = ORGAN_TYPES.find(t=>t.id===type) || ORGAN_TYPES[0];
  const organ = { id: rndId('organ'), type: t.id, name: '', x, y, props: defaultPropsFor(t.id), locked: false };
    state.organs.push(organ);
    state.selection = { type:'organ', id: organ.id };
  notifyTutorial('organPlaced', { id: organ.id, type: organ.type });
  updateInspector(); markDirty();
  // If creating a new system container, set an undo anchor so a single undo doesn't wipe it entirely
  if (type === 'isolator') { try { pushHistory(); } catch {} setUndoAnchor(); }
  }

  // Internal helpers for seeding under build lock (do not expose to UI code)
  function createOrganDirect(type, x, y, init){
    const t = ORGAN_TYPES.find(t=>t.id===type) || ORGAN_TYPES[0];
    const organ = { id: rndId('organ'), type: t.id, name: '', x, y, props: defaultPropsFor(t.id), locked: false };
    if (typeof init === 'function') init(organ);
    state.organs.push(organ);
    return organ;
  }
  function createConnectorDirect(aId, bId, type='canal', props){
    const conn = { id: rndId('sconn'), srcId: aId, dstId: bId, type, props: { enabled: true, ...(props||{}) }, flow: [], pressure: 0, locked: false };
    state.connectors.push(conn);
  try{ notifyTutorial('connectorCreated', { id: conn.id, srcId: aId, dstId: bId }); }catch{}
    return conn;
  }

  // Seed N male rodent systems. A rodent preset is a small metabolic chain + a reproductive organ.
  function seedMaleRodentSystems(count=5){
    const cx = Math.round((state.bubble?.x||400)/GRID)*GRID;
    const cy = Math.round((state.bubble?.y||260)/GRID)*GRID;
    const ringR = Math.min((state.bubble?.radius||360) - 80, 280);
    for (let i=0;i<count;i++){
      const ang = (i / count) * TAU;
      const ox = cx + Math.cos(ang) * ringR;
      const oy = cy + Math.sin(ang) * ringR;
      const gid = rndId('org');
      const created = [];
      // build a compact system around (ox, oy)
  const p = createOrganDirect('booster', ox - GRID*2, oy, (o)=>{ o.name = 'Rodent Booster'; o.props.pressure=0.7; }); created.push(p.id);
      const r = createOrganDirect('reactor', ox, oy, (o)=>{ o.name = 'Rodent Reactor'; o.props.recipe = { from:'A', to:'B', rate:0.35 }; }); created.push(r.id);
      const f = createOrganDirect('filter', ox + GRID*2, oy, (o)=>{ o.name = 'Rodent Filter'; o.props.attenuation = { toxin:0.3, nutrient:1.0 }; }); created.push(f.id);
      const s = createOrganDirect('sink', ox + GRID*4, oy, (o)=>{ o.name = 'Rodent Sink'; o.props.absorb = 0.85; }); created.push(s.id);
      const rp = createOrganDirect('repro', ox, oy + GRID*2, (o)=>{ o.name = 'Rodent Reproductive'; try{ buildReproSubsystem(o);}catch{} }); created.push(rp.id);
      // wire
      createConnectorDirect(p.id, r.id);
      createConnectorDirect(r.id, f.id);
      createConnectorDirect(f.id, s.id);
      // small branch from reactor to repro to feed signals
      createConnectorDirect(r.id, rp.id);
      // assign group + male attributes
      for (const id of created){ const o = getOrganById(id); if (o) o.groupId = gid; }
    state.groups[gid] = { name: `Rodent ${i+1}` , color: '#9fb46e', speed: 1.05, stamina: 0.9, behavior: 'wander', vx: 0, vy: 0, memberIds: created.slice(), dupCooldown: 0, autoDuplicate: false, ageTicks: 0, nutrientIn: 0 };
    const oid = rndId('orgm'); state.organisms[oid] = { name: `Rodent ${i+1}`, color: '#9fb46e', speed: 1.05, stamina: 0.9, behavior: 'wander', vx: 0, vy: 0, groupIds: [gid], ageTicks: 0, nutrientIn: 0, gender: 'male', mateCooldown: 0, autoReproduce: false };
    state.groups[gid].organismId = oid;
      // prime with some nutrient
      injectChemical(p.id, 'A', 1.0);
    }
  }

  // Build a complex single-organism group composed of multiple systems
  function seedRodentOrganism({ gender='male', name='Dunehopper Rodent' }={}){
    const cx = Math.round((state.bubble?.x||400)/GRID)*GRID;
    const cy = Math.round((state.bubble?.y||260)/GRID)*GRID;
    const gid = rndId('org');
    const created = [];

    // Helper to create and tag
    function place(type, x, y, init){ const o = createOrganDirect(type, x, y, init); o.groupId = gid; created.push(o.id); return o; }
    function link(a, b, type='canal', props){ createConnectorDirect(a.id, b.id, type, props); }

    // Fictional species: Dunehopper — a heat-adapted desert rodent
    // Systems layout around center
    // Circulatory: twin pumps + filters
  const heartL = place('booster', cx-3*GRID, cy, (o)=>{ o.name='Left Heart'; o.props.pressure=0.9; });
  const heartR = place('booster', cx+3*GRID, cy, (o)=>{ o.name='Right Heart'; o.props.pressure=0.9; });
    const bloodFilter = place('filter', cx, cy-2*GRID, (o)=>{ o.name='Hemofilter'; o.props.attenuation={ toxin:0.3, nutrient:1.0 }; });
    const bloodSink = place('sink', cx, cy-4*GRID, (o)=>{ o.name='Blood Sink'; o.props.absorb=0.85; });
    link(heartL, bloodFilter); link(bloodFilter, heartR); link(bloodFilter, bloodSink);

    // Respiratory: absorber into reactor (gas exchange) then to circulation
    const lungAbs = place('absorber', cx-2*GRID, cy-3*GRID, (o)=>{ o.name='Air Sac'; });
    const gasX = place('reactor', cx-2*GRID, cy-1*GRID, (o)=>{ o.name='Gas Exchange'; o.props.recipe={ from:'A', to:'B', rate:0.45 }; });
    link(lungAbs, gasX); link(gasX, heartL);

    // Digestive: custom emitter (gut), reactor (metabolism), excretor
    const gut = place('custom', cx-4*GRID, cy+2*GRID, (o)=>{ o.name='Gut'; o.props.color='#d9a66e'; o.props.rules=[{ type:'emit', chemId:'A', amount:0.08 }]; });
    const liver = place('reactor', cx-2*GRID, cy+2*GRID, (o)=>{ o.name='Liver'; o.props.recipe={ from:'A', to:'B', rate:0.35 }; });
    const colon = place('excretor', cx-0*GRID, cy+2*GRID, (o)=>{ o.name='Colon'; o.props.excrete=0.5; });
    link(gut, liver); link(liver, colon); link(liver, heartL);

    // Renal: filter and sink returning to heart
    const kidney = place('filter', cx+2*GRID, cy+2*GRID, (o)=>{ o.name='Kidney'; o.props.attenuation={ toxin:0.25, nutrient:0.95 }; });
    const bladder = place('sink', cx+4*GRID, cy+2*GRID, (o)=>{ o.name='Bladder'; o.props.absorb=0.9; });
    link(heartR, kidney); link(kidney, bladder);

    // Muscular: pump to distribute metabolic energy to limbs
  const myo = place('booster', cx, cy+4*GRID, (o)=>{ o.name='Muscle Booster'; o.props.pressure=0.7; });
    link(heartR, myo);

    // Neural: isolator containing a small internal circuit; connected lightly to hearts
    const brain = place('isolator', cx, cy, (o)=>{ o.name='Brain'; o.props.systemName='Neural'; o.props.allowTag='nutrient'; o.props.allowChemIds=['A','B']; o.props.subsystem={ organs:[], connectors:[] }; });
    // build a micro-circuit inside brain
    try {
      const sub = brain.props.subsystem;
      const sPump = { id: rndId('sub'), type:'pump', name:'Neuron Pump', x:-GRID, y:0, props: defaultPropsFor('pump'), locked:true };
      const sConv = { id: rndId('sub'), type:'reactor', name:'Synapse', x:GRID, y:0, props: { ...defaultPropsFor('reactor'), recipe:{ from:'A', to:'B', rate:0.3 } }, locked:true };
      const sFilt = { id: rndId('sub'), type:'filter', name:'Glia Filter', x:0, y:GRID, props: { ...defaultPropsFor('filter'), attenuation:{ toxin:0.2, nutrient:1.0 } }, locked:true };
      sub.organs.push(sPump, sConv, sFilt);
  sub.connectors.push({ id: rndId('sconn'), srcId: sPump.id, dstId: sConv.id, type:'canal', props:{enabled:true}, flow:[], pressure:0 });
  sub.connectors.push({ id: rndId('sconn'), srcId: sConv.id, dstId: sFilt.id, type:'canal', props:{enabled:true}, flow:[], pressure:0 });
    } catch {}
    link(brain, heartL); link(brain, heartR);

    // Reproductive system
    const repro = place('repro', cx+2*GRID, cy-2*GRID, (o)=>{ o.name='Reproductive System'; try{ buildReproSubsystem(o);}catch{} });
    link(heartR, repro); link(liver, repro);

    // Final touches: ambient intake
    const forage = place('absorber', cx-5*GRID, cy, (o)=>{ o.name='Foraging Intake'; });
    link(forage, gut);

    // Group settings
    state.groups[gid] = {
      name: name,
      color: '#c29e6a',
      speed: 1.1,
      stamina: 0.92,
      behavior: 'wander',
      vx: 0, vy: 0,
      memberIds: created.slice(),
      dupCooldown: 0,
      autoDuplicate: false,
      ageTicks: 0,
      nutrientIn: 0,
    };
    const oid = rndId('orgm'); state.organisms[oid] = { name, color: '#c29e6a', speed: 1.1, stamina: 0.92, behavior: 'wander', vx: 0, vy: 0, groupIds: [gid], ageTicks: 0, nutrientIn: 0, gender, mateCooldown: 0, autoReproduce: false };
    state.groups[gid].organismId = oid;

    // Prime circulation
    injectChemical(heartL.id, 'A', 1.0);
    injectChemical(gut.id, 'A', 0.5);

    // Select a central organ
    state.selection = { type:'organ', id: brain.id };
  }

  // Spawn a randomly generated organism (random type) at a random screen position
  function spawnRandomOrganism(){
  const types = ORGAN_TYPES.filter(t=> t.id!=='isolator' && !t.scenarioOnly).map(t=>t.id);
    const t = types[Math.floor(Math.random()*types.length)] || 'pump';
    const x = Math.round((camera.x + (Math.random()*canvas.width)/camera.zoom) / GRID) * GRID;
    const y = Math.round((camera.y + (Math.random()*canvas.height)/camera.zoom) / GRID) * GRID;
    const organ = { id: rndId('organ'), type: t, name: '', x, y, props: defaultPropsFor(t), locked: false };
    if (organ.type==='custom') organ.props.color = randomColor();
  if (Math.random()<0.5) organ.name = randomCoolName();
    state.organs.push(organ);
    const nearest = state.organs.filter(o=>o.id!==organ.id).sort((a,b)=> (Math.hypot(a.x-organ.x,a.y-organ.y) - Math.hypot(b.x-organ.x,b.y-organ.y)))[0];
    if (nearest && Math.hypot(nearest.x-organ.x, nearest.y-organ.y) < 240){ addConnector(organ.id, nearest.id); }
    state.selection = { type:'organ', id: organ.id }; updateInspector(); markDirty();
  }

  // ---------- Templates Gallery (Quick Start) ----------
  function ensureDefaultWorld(){
    state.world = state.world || { mode:'build', buildLocked:false, mutations:{enabled:true, rate:1} };
    state.world.mode = 'build';
    state.world.buildLocked = false;
    state.bodyName = state.bodyName || 'New Body';
    if (!state.bubble) state.bubble = { enabled:true, x: 520, y: 320, radius: 420, chemId:'A', rate:0.0, color: themePalette().bubbleFill, edge: themePalette().bubbleEdge, edgeWidth:2 };
  }
  function resetWorld(){
    state.organs = [];
    state.connectors = [];
    state.walls = [];
    state.groups = {};
    state.organisms = {};
    state.scenario = null;
    state.selection = null;
  }
  function ensureChemExists(id, name, color, tags){
    if (!state.chemicals.some(c=>c.id===id)) state.chemicals.push({ id, name, color, tags: tags||[] });
  }
  function seedMetabolicLoop(){
    ensureDefaultWorld(); resetWorld();
    ensureChemExists('A','Nutrient A','#6ea8fe',['nutrient','metabolic']);
    ensureChemExists('B','Metabolite B','#ffd27a',['metabolic']);
    const cx = Math.round((state.bubble?.x||520)/GRID)*GRID;
    const cy = Math.round((state.bubble?.y||320)/GRID)*GRID;
    const gid = rndId('org'); const created=[];
    function place(type, dx, dy, mut){ const o=createOrganDirect(type,cx+dx,cy+dy,mut); o.groupId=gid; created.push(o.id); return o; }
    function link(a,b,type='canal',props){ createConnectorDirect(a.id,b.id,type,props); }
    const pump = place('pump', -2*GRID, 0, (o)=>{ o.name='Source Pump'; o.props.rate=0.06; o.props.chemId='A'; o.props.fuel=0.6; o.props.capacity=1.0; });
    const reac = place('reactor', 0, -2*GRID, (o)=>{ o.name='Metabolism'; o.props.recipe={ from:'A', to:'B', rate:0.35 }; });
    const filt = place('filter', 2*GRID, 0, (o)=>{ o.name='Refiner'; o.props.attenuation={ toxin:0.3, nutrient:1.0, signal:1.0, structural:0.9 }; });
    const sink = place('sink', 0, 2*GRID, (o)=>{ o.name='Waste'; o.props.absorb=0.85; });
    const boost = place('booster', GRID, GRID, (o)=>{ o.name='Circulation'; o.props.pressure=0.6; });
    link(pump,reac); link(reac,filt); link(filt,boost); link(boost,sink); link(sink,pump);
    state.groups[gid] = { name:'Metabolic Loop', color:'#6ea8fe', speed:1, stamina:0.85, behavior:'wander', vx:0, vy:0, memberIds: created.slice(), dupCooldown:0, autoDuplicate:false, ageTicks:0, nutrientIn:0 };
    injectChemical(pump.id,'A',0.8);
    state.selection = { type:'organ', id:pump.id };
    updateInspector(); renderPalettes(); markDirty();
  }
  function seedSignalNetwork(){
    ensureDefaultWorld(); resetWorld();
    ensureChemExists('S','Signal S','#31c3ff',['signal']);
    const cx = Math.round((state.bubble?.x||520)/GRID)*GRID;
    const cy = Math.round((state.bubble?.y||320)/GRID)*GRID;
    const gid = rndId('net'); const created=[];
    function place(type, dx, dy, mut){ const o=createOrganDirect(type,cx+dx,cy+dy,mut); o.groupId=gid; created.push(o.id); return o; }
    function link(a,b,type='signal',props){ createConnectorDirect(a.id,b.id,type,props); }
    const n1 = place('pump', -2*GRID, 0, (o)=>{ o.name='Emitter 1'; o.props.rate=0.05; o.props.chemId='S'; o.props.fuel=0.7; });
    const n2 = place('pump', 2*GRID, 0, (o)=>{ o.name='Emitter 2'; o.props.rate=0.05; o.props.chemId='S'; o.props.fuel=0.7; });
    const iso = place('isolator', 0, 0, (o)=>{ o.name='Isolator'; o.props.allowTag='signal'; o.props.allowChemIds=['S']; o.props.wobble=0.25; });
    const filt = place('filter', 0, 2*GRID, (o)=>{ o.name='Attenuator'; o.props.attenuation={ signal:0.9, nutrient:1.0, toxin:0.6, structural:0.9 }; });
    link(n1, iso, 'signal', { boost:1.5, loss:0.02 }); link(n2, iso, 'signal', { boost:1.5, loss:0.02 }); link(iso, filt, 'signal', { boost:1.3, loss:0.03 });
    state.groups[gid] = { name:'Signal Network', color:'#31c3ff', speed:1.05, stamina:0.9, behavior:'wander', vx:0, vy:0, memberIds: created.slice(), dupCooldown:0, autoDuplicate:false, ageTicks:0, nutrientIn:0 };
    state.selection = { type:'organ', id: iso.id };
    updateInspector(); renderPalettes(); markDirty();
  }
  function seedFilterFeeder(){
    ensureDefaultWorld(); resetWorld();
    ensureChemExists('A','Nutrient A','#6ea8fe',['nutrient']);
    const cx = Math.round((state.bubble?.x||520)/GRID)*GRID;
    const cy = Math.round((state.bubble?.y||320)/GRID)*GRID;
    const gid = rndId('ff'); const created=[];
    function place(type, dx, dy, mut){ const o=createOrganDirect(type,cx+dx,cy+dy,mut); o.groupId=gid; created.push(o.id); return o; }
    function link(a,b,type='canal',props){ createConnectorDirect(a.id,b.id,type,props); }
    const abs = place('absorber', -2*GRID, 0, (o)=>{ o.name='Intake'; });
    const filt = place('filter', 0, 0, (o)=>{ o.name='Gill Filter'; o.props.attenuation={ toxin:0.2, nutrient:1.0, signal:1.0, structural:0.9 }; });
    const pump = place('pump', 2*GRID, 0, (o)=>{ o.name='Circulator'; o.props.rate=0.05; });
    const sink = place('sink', 0, 2*GRID, (o)=>{ o.name='Waste'; o.props.absorb=0.9; });
    link(abs, filt); link(filt, pump); link(pump, sink);
    state.groups[gid] = { name:'Filter Feeder', color:'#9fb46e', speed:1, stamina:0.9, behavior:'wander', vx:0, vy:0, memberIds: created.slice(), dupCooldown:0, autoDuplicate:false, ageTicks:0, nutrientIn:0 };
    state.selection = { type:'organ', id: filt.id };
    updateInspector(); renderPalettes(); markDirty();
  }
  function openTemplateGallery(){
    const overlay = document.createElement('div');
    overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background='rgba(0,0,0,0.4)'; overlay.style.zIndex='9999'; overlay.style.display='flex'; overlay.style.alignItems='center'; overlay.style.justifyContent='center';
    const panel = document.createElement('div');
    panel.style.width='780px'; panel.style.maxWidth='90vw'; panel.style.maxHeight='80vh'; panel.style.overflow='auto'; panel.style.background= (state.ui.theme==='light'?'#fff':'#0e1427'); panel.style.border='1px solid #334'; panel.style.borderRadius='10px'; panel.style.boxShadow='0 8px 30px rgba(0,0,0,0.3)'; panel.style.padding='16px';
    panel.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;justify-content:space-between;margin-bottom:8px;">
        <div style="font:600 16px Segoe UI;">Start from a template</div>
        <button id="tpl-close" class="secondary">Close</button>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px;">
        ${[
          { id:'meta', name:'Metabolic Loop', desc:'Closed-loop metabolism with pump, reactor, filter, sink.', action:'meta' },
          { id:'signal', name:'Signal Network', desc:'Signal emitters through an isolator and attenuator.', action:'signal' },
          { id:'feeder', name:'Filter Feeder', desc:'Absorb ambient, filter, circulate, excrete.', action:'feeder' },
          { id:'dna', name:'DNA Replication (Scenario)', desc:'Guided visualization of replication fork.', action:'dna' },
          { id:'tree', name:'Tree Growth (Scenario)', desc:'Stationary plant that grows with nutrients.', action:'tree' },
          { id:'dune', name:'Dunehopper Organism', desc:'Complex desert rodent organism.', action:'dune' },
        ].map(t=>`
          <div data-action="${t.action}" class="card" style="padding:10px;border:1px solid #2a3652;border-radius:8px;cursor:pointer;">
            <div style="font-weight:600;margin-bottom:4px;">${t.name}</div>
            <div class="muted" style="font-size:12px;">${t.desc}</div>
            <div style="margin-top:8px;text-align:right;"><button class="tool">Create</button></div>
          </div>
        `).join('')}
      </div>
    `;
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    function close(){ document.body.removeChild(overlay); }
    panel.querySelector('#tpl-close').onclick = close;
    panel.querySelectorAll('.card').forEach(card=>{
      card.onclick = ()=>{
        const act = card.getAttribute('data-action');
        if (act==='meta') seedMetabolicLoop();
        else if (act==='signal') seedSignalNetwork();
        else if (act==='feeder') seedFilterFeeder();
        else if (act==='dna') startDNAScenario();
        else if (act==='tree') startTreeScenario();
        else if (act==='dune') seedRodentOrganism({ name:'Dunehopper Rodent', gender:'male' });
        close();
      };
    });
  }

  // ---------- Designer (Global Tweaks & Script) ----------
  function getDesign(){
    const d = (state.design ||= {});
    if (typeof d.exposureDecay !== 'number') d.exposureDecay = 0.94;
    if (typeof d.senseRadius !== 'number') d.senseRadius = 280;
    if (typeof d.alignRadius !== 'number') d.alignRadius = 160;
    if (typeof d.alignStrength !== 'number') d.alignStrength = 0.02;
    if (typeof d.enableProximity !== 'boolean') d.enableProximity = true;
  // Global transport defaults
  if (typeof d.defaultMembranePerm !== 'number') d.defaultMembranePerm = 0.7; // higher ease by default
  if (typeof d.passThroughBias !== 'boolean') d.passThroughBias = true; // bias nutrients/signals
    if (typeof d.script !== 'string') d.script = `// Return hooks: any of these are optional.
return {
  onBeforeStep(api, state) {
    // called each tick before the sim updates
  },
  onAfterStep(api, state) {
    // called each tick after the sim updates
  },
  onDraw(api, ctx) {
    // draw custom overlays
  },
  onHud(api) {
    // return string to append to HUD, or nothing
  }
};`;
    return d;
  }
  function compileGameScript(){
    const d = getDesign();
    const src = d.script || '';
    let hooks = null, err = null;
    try {
      const fn = new Function('api','state','ctx', '"use strict";\n' + src);
      hooks = fn(makeScenarioAPI(), state, null);
      if (hooks && typeof hooks === 'object'){
        const safe = {};
        if (typeof hooks.onBeforeStep === 'function') safe.onBeforeStep = hooks.onBeforeStep;
        if (typeof hooks.onAfterStep === 'function') safe.onAfterStep = hooks.onAfterStep;
        if (typeof hooks.onDraw === 'function') safe.onDraw = hooks.onDraw;
        if (typeof hooks.onHud === 'function') safe.onHud = hooks.onHud;
        state.design.hooks = safe;
      } else {
        state.design.hooks = {};
      }
    } catch (e){ err = e; state.design.hooks = {}; console.error('Game Script error:', e); }
    return { hooks: state.design.hooks, error: err };
  }
  function openDesigner(){
    const d = getDesign();
    const overlay = document.createElement('div');
    overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background='rgba(0,0,0,0.4)'; overlay.style.zIndex='9999'; overlay.style.display='flex'; overlay.style.alignItems='center'; overlay.style.justifyContent='center';
    const panel = document.createElement('div');
    panel.style.width='900px'; panel.style.maxWidth='95vw'; panel.style.maxHeight='85vh'; panel.style.overflow='auto'; panel.style.background= (state.ui.theme==='light'?'#fff':'#0e1427'); panel.style.border='1px solid #334'; panel.style.borderRadius='10px'; panel.style.boxShadow='0 8px 30px rgba(0,0,0,0.3)'; panel.style.padding='16px';
    panel.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;justify-content:space-between;margin-bottom:8px;">
        <div style="font:600 16px Segoe UI;">Designer — Global Tweaks & Script</div>
        <div class="muted">Ctrl+D</div>
      </div>
      <div class="card" style="margin:.25rem 0;padding:.5rem;">
        <div class="prop"><label>Proximity Interactions</label><label><input id="dg-prox" type="checkbox" ${d.enableProximity?'checked':''}/> enabled</label></div>
        <div class="prop"><label>Sense Radius</label><input id="dg-sense" type="range" min="80" max="600" step="10" value="${d.senseRadius}"><div class="muted">${d.senseRadius}px</div></div>
        <div class="prop"><label>Align Radius</label><input id="dg-alignR" type="range" min="40" max="400" step="10" value="${d.alignRadius}"><div class="muted">${d.alignRadius}px</div></div>
        <div class="prop"><label>Align Strength</label><input id="dg-alignS" type="range" min="0" max="0.1" step="0.005" value="${d.alignStrength}"><div class="muted">${d.alignStrength.toFixed(3)}</div></div>
        <div class="prop"><label>Exposure Decay</label><input id="dg-decay" type="range" min="0.5" max="0.995" step="0.005" value="${d.exposureDecay}"><div class="muted">${d.exposureDecay.toFixed(3)}</div></div>
      </div>
      <div class="card" style="margin:.25rem 0;padding:.5rem;">
        <div class="prop"><label>Transport Ease</label><div class="muted">Defaults that make it easier for chemicals to traverse membranes.</div></div>
        <div class="prop"><label>Default Membrane Permeability</label><input id="dg-mperm" type="range" min="0" max="1" step="0.05" value="${d.defaultMembranePerm}"><div class="muted">${d.defaultMembranePerm.toFixed(2)}</div></div>
        <div class="prop"><label><input id="dg-bias" type="checkbox" ${d.passThroughBias?'checked':''}/> Bias nutrients & signals to pass faster</label></div>
      </div>
      <div class="card" style="margin:.25rem 0;padding:.5rem;">
        <div class="prop"><label>Game Script (Advanced)</label><div class="muted">Return an object with optional hooks: onBeforeStep(api,state), onAfterStep(api,state), onDraw(api,ctx), onHud(api).</div></div>
        <textarea id="dg-script" style="width:100%;height:240px;font:12px Consolas, monospace;">${(d.script||'')}</textarea>
        <div class="row" style="margin-top:6px;gap:8px;justify-content:flex-end;"><button id="dg-apply" class="tool">Apply</button><button id="dg-close" class="secondary">Close</button></div>
      </div>
    `;
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    function close(){ document.body.removeChild(overlay); }
  const sense = panel.querySelector('#dg-sense');
    const alignR = panel.querySelector('#dg-alignR');
    const alignS = panel.querySelector('#dg-alignS');
    const decay = panel.querySelector('#dg-decay');
    const prox = panel.querySelector('#dg-prox');
  const mperm = panel.querySelector('#dg-mperm');
  const bias = panel.querySelector('#dg-bias');
    const scriptEl = panel.querySelector('#dg-script');
    const applyBtn = panel.querySelector('#dg-apply');
    panel.querySelector('#dg-close').onclick = close;
    function reflect(){
      sense.parentElement.querySelector('.muted').textContent = `${parseInt(sense.value||d.senseRadius)}px`;
      alignR.parentElement.querySelector('.muted').textContent = `${parseInt(alignR.value||d.alignRadius)}px`;
      alignS.parentElement.querySelector('.muted').textContent = `${(parseFloat(alignS.value||d.alignStrength)).toFixed(3)}`;
      decay.parentElement.querySelector('.muted').textContent = `${(parseFloat(decay.value||d.exposureDecay)).toFixed(3)}`;
      if (mperm) mperm.parentElement.querySelector('.muted').textContent = `${(parseFloat(mperm.value||d.defaultMembranePerm)).toFixed(2)}`;
    }
    sense.oninput = reflect; alignR.oninput = reflect; alignS.oninput = reflect; decay.oninput = reflect; if (mperm) mperm.oninput = reflect;
    applyBtn.onclick = ()=>{
      const dd = getDesign();
      dd.enableProximity = !!prox.checked;
      dd.senseRadius = parseInt(sense.value)||dd.senseRadius;
      dd.alignRadius = parseInt(alignR.value)||dd.alignRadius;
      dd.alignStrength = parseFloat(alignS.value)||dd.alignStrength;
      dd.exposureDecay = parseFloat(decay.value)||dd.exposureDecay;
      if (mperm) dd.defaultMembranePerm = clamp(parseFloat(mperm.value)||dd.defaultMembranePerm, 0, 1);
      dd.passThroughBias = !!(bias && bias.checked);
      dd.script = String(scriptEl.value||'');
      const { error } = compileGameScript();
      if (error){ alert('Script error: ' + error.message); }
      markDirty();
    };
  }

  // Spawn a compact, sensible multi-organ organism as a group
  function spawnComplexOrganism(){
    const centerX = Math.round((camera.x + (Math.random()*canvas.width)/camera.zoom) / GRID) * GRID;
    const centerY = Math.round((camera.y + (Math.random()*canvas.height)/camera.zoom) / GRID) * GRID;
    const groupId = rndId('org');
    const created = [];

    function place(type, dx, dy, mutate){
      const x = centerX + dx; const y = centerY + dy;
      addOrgan(type, x, y);
      const o = state.organs[state.organs.length - 1];
      if (mutate && o) mutate(o);
      created.push(o.id);
      return o.id;
    }

  // Choose a template weighted by complexity
  const comp = Math.max(1, Math.min(5, state.world?.spawnComplexity||1));
  // Higher complexity biases toward richer templates
  const template = comp >= 4 ? 2 : (comp >= 2 ? Math.floor(Math.random()*3) : Math.floor(Math.random()*2));
    let ids = {};
    if (template === 0){
      // Loop: pump -> reactor(A->B) -> filter -> sink + pressure booster back to pump
  ids.p = place('pump', -2*GRID, 0);
      ids.r = place('reactor', 0, -2*GRID, (o)=>{ o.props.recipe = { from: 'A', to: 'B', rate: 0.35 }; });
      ids.f = place('filter', 2*GRID, 0, (o)=>{ o.props.attenuation = { toxin: 0.3, nutrient: 1.0 }; o.props.applyIn = true; o.props.applyOut = true; });
      ids.s = place('sink', 0, 2*GRID, (o)=>{ o.props.absorb = 0.85; });
      addConnector(ids.p, ids.r);
      addConnector(ids.r, ids.f);
      const booster = place('custom', GRID, GRID, (o)=>{ o.props = { ...(o.props||{}), rules: [{ type:'pressure', amount:0.3 }] }; });
      addConnector(ids.f, booster);
      addConnector(booster, ids.s);
      addConnector(ids.s, ids.p);
      // Add optional extras based on complexity
      for (let i=0; i<comp-1; i++){
        const dx = (Math.random()<0.5?-1:1) * (GRID + Math.random()*GRID*2);
        const dy = (Math.random()<0.5?-1:1) * (GRID + Math.random()*GRID*2);
        const extra = place(Math.random()<0.5?'absorber':'excretor', dx, dy, (o)=>{ if (o.type==='excretor') o.props.excrete = 0.3 + Math.random()*0.4; });
        addConnector(ids.r, extra);
      }
    } else if (template === 1){
      // Metabolic chain with absorber feed: pump -> reactor1(A->B) -> reactor2(B->A) -> excretor; absorber feeding reactor1
  ids.pu = place('pump', -2*GRID, 0);
      ids.r1 = place('reactor', 0, 0, (o)=>{ o.props.recipe = { from:'A', to:'B', rate:0.4 }; });
      ids.r2 = place('reactor', 2*GRID, 0, (o)=>{ o.props.recipe = { from:'B', to:'A', rate:0.25 }; });
      ids.ex = place('excretor', 4*GRID, 0, (o)=>{ o.props.excrete = 0.4; });
      ids.ab = place('absorber', 0, -2*GRID);
      addConnector(ids.pu, ids.r1);
      addConnector(ids.r1, ids.r2);
      addConnector(ids.r2, ids.ex);
      addConnector(ids.ab, ids.r1);
      // complexity can branch an extra side organ
      if (comp>=3){ const bo = place('custom', 2*GRID, -2*GRID, (o)=>{ o.props.rules=[{ type:'emit', chemId: Math.random()<0.5?'A':'B', amount: 0.03+Math.random()*0.05 }]; }); addConnector(ids.r2, bo); }
    } else {
      // Dual path: pump splits to two filters, merges at sink through a booster node
  ids.p = place('pump', -2*GRID, 0);
      ids.f1 = place('filter', 0, -2*GRID, (o)=>{ o.props.attenuation = { toxin:0.2, nutrient:1.0 }; });
      ids.f2 = place('filter', 0, 2*GRID, (o)=>{ o.props.attenuation = { toxin:0.5, nutrient:0.9 }; });
      ids.s = place('sink', 2*GRID, 0, (o)=>{ o.props.absorb = 0.8; });
      addConnector(ids.p, ids.f1);
      addConnector(ids.p, ids.f2);
      const join = place('custom', GRID, 0, (o)=>{ o.props = { ...(o.props||{}), rules:[{ type:'pressure', amount:0.25 }] }; });
      addConnector(ids.f1, join);
      addConnector(ids.f2, join);
      addConnector(join, ids.s);
      // Add second join path at higher complexity
      if (comp>=4){ const f3 = place('filter', 0, 0, (o)=>{ o.props.attenuation={ toxin:0.35, nutrient:0.95 }; }); addConnector(ids.p, f3); addConnector(f3, join); }
    }

    // Tag group and record
    for (const id of created){ const o = getOrganById(id); if (o) o.groupId = groupId; }
  const gName = randomCoolName();
  state.groups[groupId] = { name: gName , color: randomColor(), speed: 1, stamina: 0.85, behavior: 'wander', vx: (Math.random()-0.5)*20, vy: (Math.random()-0.5)*20, memberIds: created.slice(), dupCooldown: 0, autoDuplicate: false, gender: randomGender(), mateCooldown: 0, autoReproduce: false };

    // Create an organism entity with the same cool name
    const oid = rndId('orgm');
    state.organisms[oid] = { name: gName, color: state.groups[groupId].color, speed: 1, stamina: 0.85, behavior: 'wander', vx: 0, vy: 0, groupIds: [groupId], ageTicks: 0, nutrientIn: 0, gender: randomGender(), mateCooldown: 0, autoReproduce: false };
    state.groups[groupId].organismId = oid;

    // Prime with a nutrient packet to get things going
    injectChemical(created[0], 'A', 1.0);
    state.selection = { type:'organ', id: created[0] };
    updateInspector(); markDirty();
  }

  function addConnector(srcId, dstId){
  if (state.world.buildLocked){ status.textContent='Build locked in this mode.'; return; }
  const exists = state.connectors.find(c => c && (((c.srcId||c.a)===srcId && (c.dstId||c.b)===dstId) || ((c.srcId||c.a)===dstId && (c.dstId||c.b)===srcId)));
    if (exists) return;
    const type = selConnType?.value || 'canal';
  const conn = { id: rndId('conn'), srcId, dstId, type, props: { enabled: true }, flow: [], pressure: 0, locked: false };
    state.connectors.push(conn);
    state.selection = { type:'conn', id: conn.id };
  updateInspector(); markDirty();
  }

  // Duplicate a group (system) by cloning its organs near the original and reconnecting the internal graph
  function duplicateGroup(groupId){
    const g = state.groups[groupId]; if (!g) return null;
    // Only allow duplication after some age threshold to simulate maturation (~1000 ticks)
    if ((g.ageTicks||0) < 1000){ status.textContent = 'Too early to duplicate. Needs ~1000 ticks.'; return null; }
    const members = (g.memberIds||[]).map(getOrganById).filter(Boolean);
    if (!members.length) return null;
    // compute centroid
    let mx=0,my=0; for (const o of members){ mx+=o.x; my+=o.y; } mx/=members.length; my/=members.length;
    const offsetX = (Math.random()<0.5?-1:1) * (organRadius*3 + Math.random()*40);
    const offsetY = (Math.random()<0.5?-1:1) * (organRadius*3 + Math.random()*40);
    const newGroupId = rndId('org');
    const idMap = new Map();
    // clone organs
    for (const m of members){
      // Create directly to bypass build locks (evolutionary duplication)
      const o = { id: rndId('organ'), type: m.type, name: m.name, x: Math.round((m.x + offsetX)/GRID)*GRID, y: Math.round((m.y + offsetY)/GRID)*GRID, props: JSON.parse(JSON.stringify(m.props||{})), locked: false, groupId: newGroupId };
      state.organs.push(o);
      idMap.set(m.id, o.id);
    }
    // clone connectors within the group
    const memberSet = new Set(members.map(m=>m.id));
    for (const c of state.connectors){
      const ca = c.srcId||c.a, cb = c.dstId||c.b;
      if (memberSet.has(ca) && memberSet.has(cb)){
        const na = idMap.get(ca), nb = idMap.get(cb);
  if (na && nb) state.connectors.push({ id: rndId('conn'), srcId: na, dstId: nb, type: c.type||'canal', props: { enabled: true, ...(c.props||{}) }, flow: [], pressure: 0, locked: false });
      }
    }
    // create group state
    const created = Array.from(idMap.values());
  const child = { name: `${g.name || 'System'}*`, color: g.color, speed: g.speed||1, stamina: Math.max(0.5, (g.stamina||0.8)-0.1), behavior: g.behavior||'wander', vx: (Math.random()-0.5)*20, vy: (Math.random()-0.5)*20, memberIds: created, dupCooldown: 240, autoDuplicate: g.autoDuplicate||false, ageTicks: 0, nutrientIn: 0, gender: randomGender(), mateCooldown: 300, autoReproduce: !!g.autoReproduce };
    // Complex mutation on duplication if enabled
    if (state.world?.mutations?.enabled){
      performComplexMutation(child);
    }
    state.groups[newGroupId] = child;
    // prevent spamming
    g.dupCooldown = 240; // ~4 seconds at 60fps
    // select something from the new group
    state.selection = { type:'organ', id: created[0] };
    updateInspector(); markDirty();
    return newGroupId;
  }

  // Sexual reproduction: combine two groups into a child
  function reproduceGroups(gidA, gidB){
    const a = state.groups[gidA], b = state.groups[gidB];
    if (!a || !b) return null;
    // require reproductive organ presence
    if (!groupHasRepro(a) || !groupHasRepro(b)) return null;
    // maturity and cooldown
    if ((a.ageTicks||0) < 1000 || (b.ageTicks||0) < 1000) return null;
    if ((a.mateCooldown||0)>0 || (b.mateCooldown||0)>0) return null;
    // stamina cost
    if ((a.stamina??0) < 0.6 || (b.stamina??0) < 0.6) return null;
    // gender compatibility: allow male/female pairs or hermaphrodite
    const ga = a.gender||'unknown', gb = b.gender||'unknown';
    const compatible = (ga==='hermaphrodite' || gb==='hermaphrodite') || (ga==='male' && gb==='female') || (ga==='female' && gb==='male');
    if (!compatible) return null;
    const memA = (a.memberIds||[]).map(getOrganById).filter(Boolean);
    const memB = (b.memberIds||[]).map(getOrganById).filter(Boolean);
    if (!memA.length || !memB.length) return null;
    // child placement near midpoint of centroids
    const ca = centroidOfGroup(a), cb = centroidOfGroup(b);
    const mid = { x: (ca.x+cb.x)/2, y: (ca.y+cb.y)/2 };
    const offsetX = (Math.random()<0.5?-1:1) * (organRadius*3 + Math.random()*40);
    const offsetY = (Math.random()<0.5?-1:1) * (organRadius*3 + Math.random()*40);
    const newGroupId = rndId('org');
    const idMap = new Map();
    const sourceMembers = memA; // pick parent A as structural template
    for (const m of sourceMembers){
      const o = { id: rndId('organ'), type: m.type, name: m.name, x: Math.round((m.x - ca.x + mid.x + offsetX)/GRID)*GRID, y: Math.round((m.y - ca.y + mid.y + offsetY)/GRID)*GRID, props: JSON.parse(JSON.stringify(m.props||{})), locked: false, groupId: newGroupId };
      state.organs.push(o); idMap.set(m.id, o.id);
    }
    // clone connectors within template
    const memberSet = new Set(sourceMembers.map(m=>m.id));
  for (const c of state.connectors){ const ca=c.srcId||c.a, cb=c.dstId||c.b; if (memberSet.has(ca) && memberSet.has(cb)){ const na=idMap.get(ca), nb=idMap.get(cb); if (na&&nb) state.connectors.push({ id: rndId('conn'), srcId: na, dstId: nb, type: c.type||'canal', props: { enabled: true, ...(c.props||{}) }, flow: [], pressure: 0, locked: false }); } }
    const created = Array.from(idMap.values());
    // blend traits
    const t = 0.5 + (Math.random()-0.5)*0.2; // slight skew
    const child = {
      name: `${a.name||'A'}-${b.name||'B'}`,
      color: blendHexColors(a.color||'#6ea8fe', b.color||'#6ea8fe', 0.5),
      speed: clamp((a.speed||1)*(1-t) + (b.speed||1)*t + (Math.random()-0.5)*0.1, 0.2, 2),
      stamina: clamp((a.stamina??0.8)*(1-t) + (b.stamina??0.8)*t + (Math.random()-0.5)*0.1, 0, 1),
      behavior: Math.random()<0.5 ? (a.behavior||'wander') : (b.behavior||'wander'),
      vx: (Math.random()-0.5)*20, vy: (Math.random()-0.5)*20,
      memberIds: created, dupCooldown: 240, autoDuplicate: false,
      ageTicks: 0, nutrientIn: 0,
      gender: randomGender(), mateCooldown: 600, autoReproduce: false
    };
    // mutation pass if enabled
    if (state.world?.mutations?.enabled){ performComplexMutation(child); }
    state.groups[newGroupId] = child;
    // apply costs/cooldowns
    a.stamina = Math.max(0, (a.stamina??0) - 0.2); b.stamina = Math.max(0, (b.stamina??0) - 0.2);
    a.mateCooldown = 600; b.mateCooldown = 600;
    state.selection = { type:'organ', id: created[0] };
    updateInspector(); markDirty();
    return newGroupId;
  }

  // Organism-level sexual reproduction
  function reproduceOrganisms(orgA, orgB, preferGroupId){
    if (!orgA || !orgB) return null;
    // require reproductive presence
    if (!organismHasRepro(orgA) || !organismHasRepro(orgB)) return null;
    // maturity and cooldown
    if ((orgA.ageTicks||0) < 1000 || (orgB.ageTicks||0) < 1000) return null;
    if ((orgA.mateCooldown||0)>0 || (orgB.mateCooldown||0)>0) return null;
    // stamina cost
    if ((orgA.stamina??0) < 0.6 || (orgB.stamina??0) < 0.6) return null;
    // gender compatibility
    const ga = orgA.gender||'unknown', gb = orgB.gender||'unknown';
    const compatible = (ga==='hermaphrodite' || gb==='hermaphrodite') || (ga==='male' && gb==='female') || (ga==='female' && gb==='male');
    if (!compatible) return null;
    // choose a template group from A (prefer the provided group if part of orgA)
    const templateGroupId = (preferGroupId && (orgA.groupIds||[]).includes(preferGroupId)) ? preferGroupId : (orgA.groupIds||[])[0];
    const tg = getGroup(templateGroupId); if (!tg) return null;
    const members = (tg.memberIds||[]).map(getOrganById).filter(Boolean); if (!members.length) return null;
    // place child near midpoint of organism centroids
    const ca = centroidOfOrganism(orgA), cb = centroidOfOrganism(orgB);
    const mid = { x:(ca.x+cb.x)/2, y:(ca.y+cb.y)/2 };
    const offsetX = (Math.random()<0.5?-1:1) * (organRadius*3 + Math.random()*40);
    const offsetY = (Math.random()<0.5?-1:1) * (organRadius*3 + Math.random()*40);
    const newGroupId = rndId('org');
    const idMap = new Map();
    for (const m of members){
      const o = { id: rndId('organ'), type: m.type, name: m.name, x: Math.round((m.x - ca.x + mid.x + offsetX)/GRID)*GRID, y: Math.round((m.y - ca.y + mid.y + offsetY)/GRID)*GRID, props: JSON.parse(JSON.stringify(m.props||{})), locked: false, groupId: newGroupId };
      state.organs.push(o); idMap.set(m.id, o.id);
    }
    // clone connectors within template group
    const memberSet = new Set(members.map(m=>m.id));
  for (const c of state.connectors){ const ca=c.srcId||c.a, cb=c.dstId||c.b; if (memberSet.has(ca) && memberSet.has(cb)){ const na=idMap.get(ca), nb=idMap.get(cb); if (na&&nb) state.connectors.push({ id: rndId('conn'), srcId: na, dstId: nb, type: c.type||'canal', props: { enabled: true, ...(c.props||{}) }, flow: [], pressure: 0, locked: false }); } }
    const created = Array.from(idMap.values());
    // make a new group and organism child
    const t = 0.5 + (Math.random()-0.5)*0.2;
    const childGroup = { name: `${orgA.name||'A'}-${orgB.name||'B'}`, color: blendHexColors(orgA.color||'#6ea8fe', orgB.color||'#6ea8fe', 0.5), speed: clamp((orgA.speed||1)*(1-t)+(orgB.speed||1)*t + (Math.random()-0.5)*0.1, 0.2, 2), stamina: clamp((orgA.stamina??0.8)*(1-t)+(orgB.stamina??0.8)*t + (Math.random()-0.5)*0.1, 0, 1), behavior: Math.random()<0.5 ? (orgA.behavior||'wander') : (orgB.behavior||'wander'), vx: (Math.random()-0.5)*20, vy: (Math.random()-0.5)*20, memberIds: created, dupCooldown: 240, autoDuplicate: false, ageTicks: 0, nutrientIn: 0 };
    state.groups[newGroupId] = childGroup;
    const newOrgId = rndId('orgm');
    state.organisms[newOrgId] = { name: childGroup.name, color: childGroup.color, speed: childGroup.speed, stamina: childGroup.stamina, behavior: childGroup.behavior, vx: childGroup.vx, vy: childGroup.vy, groupIds: [newGroupId], ageTicks: 0, nutrientIn: 0, gender: randomGender(), mateCooldown: 600, autoReproduce: false };
    // link backref
    childGroup.organismId = newOrgId;
    // mutation pass uses existing group mutation for internal structure
    if (state.world?.mutations?.enabled){ performComplexMutation(childGroup); }
    // Apply costs/cooldowns at organism level
    orgA.stamina = Math.max(0, (orgA.stamina??0) - 0.2); orgB.stamina = Math.max(0, (orgB.stamina??0) - 0.2);
    orgA.mateCooldown = 600; orgB.mateCooldown = 600;
    // select something from the new group
    state.selection = { type:'organ', id: created[0] };
    updateInspector(); markDirty();
    return newOrgId;
  }

  function performComplexMutation(group){
  // Mutations can: tweak group attributes, recolor (rare), add organ inside reproductive subsystem, or attach an auxiliary organ outside
    // 1) Attribute tweaks
    if (Math.random()<0.7){ group.speed = clamp((group.speed||1) + (Math.random()-0.5)*0.2, 0.2, 2); }
    if (Math.random()<0.7){ group.stamina = clamp((group.stamina??0.8) + (Math.random()-0.5)*0.2, 0, 1); }
    if (Math.random()<0.4){ group.behavior = ['wander','seek','avoid'][Math.floor(Math.random()*3)]; }
    // Color shift becomes more likely with prior nutrient exposure
    const colorChance = Math.min(0.05 + (group.nutrientIn||0)*0.001, 0.25);
    if (Math.random() < colorChance){ group.color = randomColor(); }
  // 2) Structural mutation: choose a member, maybe reproductive system, and add a connected organ
    const members = (group.memberIds||[]).map(getOrganById).filter(Boolean);
    if (!members.length) return;
    const anchor = members[Math.floor(Math.random()*members.length)];
    const outside = Math.random()<0.5;
    if (outside){
      // add a new organ near the anchor and connect
      const types = ['pump','filter','reactor','sink','excretor','absorber'];
      const t = types[Math.floor(Math.random()*types.length)];
      const offX = (Math.random()<0.5?-1:1) * (organRadius*2 + Math.random()*GRID*2);
      const offY = (Math.random()<0.5?-1:1) * (organRadius*2 + Math.random()*GRID*2);
      const neo = { id: rndId('organ'), type: t, name: '', x: Math.round((anchor.x + offX)/GRID)*GRID, y: Math.round((anchor.y + offY)/GRID)*GRID, props: defaultPropsFor(t), locked: false, groupId: anchor.groupId };
      state.organs.push(neo); (state.groups[neo.groupId].memberIds||[]).push(neo.id);
  state.connectors.push({ id: rndId('conn'), srcId: anchor.id, dstId: neo.id, type: 'canal', props: { enabled: true }, flow: [], pressure: 0, locked: false });
      // slight sensible tweaks by type
      if (t==='filter'){ neo.props.attenuation = { toxin:0.3 + Math.random()*0.3, nutrient: 0.9 + Math.random()*0.1 }; }
      if (t==='reactor'){ neo.props.recipe = { from:'A', to:'B', rate: 0.2 + Math.random()*0.5 }; }
    } else {
      // try add inside reproductive subsystem if anchor is repro
      const repro = members.find(m=>m.type==='repro');
      if (repro){ if (!repro.props.subsystem) buildReproSubsystem(repro);
        const sub = repro.props.subsystem;
        const sid = rndId('sub');
        const t = Math.random()<0.5 ? 'reactor' : 'filter';
        const o = { id: sid, type: t, name: t==='reactor'?'Enzyme':'Shunt', x: (Math.random()-0.5)*GRID*4, y: (Math.random()-0.5)*GRID*4, props: defaultPropsFor(t), locked: true };
        if (t==='reactor') o.props.recipe = { from:'A', to:'B', rate: 0.25 + Math.random()*0.4 };
        if (t==='filter') o.props.attenuation = { toxin: 0.2 + Math.random()*0.4, nutrient: 0.8 + Math.random()*0.2 };
        sub.organs.push(o);
        // connect to a nearby node in subsystem
  if (sub.organs.length>=2){ const tgt = sub.organs[Math.floor(Math.random()*(sub.organs.length-1))]; sub.connectors.push({ id: rndId('sconn'), srcId: tgt.id, dstId: o.id, type:'canal', props:{enabled:true}, flow:[], pressure:0 }); }
      }
    }
  }

  function addWall(a, b){
  if (state.world.buildLocked){ status.textContent='Build locked in this mode.'; return; }
  // Interpret as bubble: a=center, b=perimeter point
  const cx = a.x, cy = a.y; const r = Math.max(10, Math.hypot(b.x-cx, b.y-cy));
  const wall = { id: rndId('bubble'), x: cx, y: cy, r, type: 'protect', props: { allowChemIds: [], allowTag: null, permeability: 0.2, chemId: null, rate: 0.0, targetTag: 'nutrient', color: '#445', width: 6 }, locked: false };
    state.walls.push(wall);
    state.selection = { type:'wall', id: wall.id };
  updateInspector(); markDirty();
  }

  function delSelection(){
    if (!state.selection) return;
    if (state.selection.type==='organ'){
      const id = state.selection.id;
  const o = getOrganById(id); if (o?.locked){ status.textContent='Locked: cannot delete organ'; return; }
  state.connectors = state.connectors.filter(c => (c.srcId||c.a)!==id && (c.dstId||c.b)!==id);
      state.organs = state.organs.filter(o => o.id!==id);
      // remove from group
      if (o?.groupId && state.groups[o.groupId]){
        const g = state.groups[o.groupId];
        g.memberIds = (g.memberIds||[]).filter(x=>x!==id);
        if (g.memberIds.length === 0) delete state.groups[o.groupId];
      }
    }
    if (state.selection.type==='conn'){
      const id = state.selection.id;
  const c = state.connectors.find(x=>x.id===id); if (c?.locked){ status.textContent='Locked: cannot delete connector'; return; }
      state.connectors = state.connectors.filter(c => c.id!==id);
    }
    if (state.selection.type==='wall'){
      const id = state.selection.id;
  const w = state.walls.find(x=>x.id===id); if (w?.locked){ status.textContent='Locked: cannot delete wall'; return; }
      state.walls = state.walls.filter(w => w.id!==id);
    }
  state.selection = null; updateInspector(); markDirty();
  }

  function injectChemical(organId, chemicalId, concentration){
    const chem = getChem(chemicalId); if (!chem) return;
    // If target is a pump, bind this chemical so it emits it continuously
    const organ = state.organs.find(o=>o.id===organId);
    if (organ && organ.type==='pump'){
  const cap = Math.max(0, (organ.props?.capacity ?? 1.0));
  const fuel = Math.max(0, Math.min(cap, (organ.props?.fuel ?? 0) + (concentration||0)));
  if (getChem(chemicalId)){
    organ.props = { ...(organ.props||{}), chemId: chemicalId, fuel };
  } else {
    // keep fuel only; don't bind invalid chemical
    organ.props = { ...(organ.props||{}), fuel };
  }
      markDirty();
    }
    // push packet to all outgoing connectors from this organ
    for (const conn of state.connectors){
      const ca = conn.srcId||conn.a, cb = conn.dstId||conn.b;
      if (ca===organId || cb===organId){
  const s = sanitizePacketSpec({ chemicalId, concentration }); if (!s) continue;
  const fromIsA = (ca===organId);
  conn.flow.push({ chemicalId: s.chemicalId, concentration: s.concentration, pos: fromIsA ? 0 : 1, dir: fromIsA ? +1 : -1 });
  notifyTutorial('injected', { organId, chemicalId, concentration });
      }
    }
  }

  // Effects applied while traveling through a connector, influenced by endpoint organs
  function connectorEffects(conn, a, b, packet){
    // defaults
  let speedScale = 1.0;
  // Look up chemical if valid
  const chem = getChem(packet.chemicalId);
  const tags = chem?.tags||[];
  const cprops = chem?.props||{};
  // Global per-chemical speed buffs (e.g., Special organ)
  if (chem) speedScale *= chemSpeedBuff(chem.id);
    // Boosters speed up nearby connectors
    if (a?.type==='booster' || b?.type==='booster') speedScale *= 1.25;
    // Filters can attenuate on the way out (applyOut)
    const applyFilterOut = (organ) => {
      if (!organ || organ.type!=='filter') return;
      const props = organ.props||{};
      if (props.applyOut === false) return;
      // apply attenuation similar to ability
      const allow = props.allowChemIds||[]; const block = props.blockChemIds||[];
      if (block.includes(packet.chemicalId)) { packet.concentration = 0; return; }
      if (allow.length>0 && !allow.includes(packet.chemicalId)) packet.concentration *= 0.2;
  if (tags.includes('toxin')) packet.concentration *= clamp(props.attenuation?.toxin ?? 0.4, 0, 1);
  if (tags.includes('nutrient')) packet.concentration *= clamp(props.attenuation?.nutrient ?? 1.0, 0, 1);
  if (tags.includes('signal')) packet.concentration *= clamp(props.attenuation?.signal ?? 1.0, 0, 1);
  if (tags.includes('structural')) packet.concentration *= clamp(props.attenuation?.structural ?? 0.9, 0, 1);
      // conversion on the way out
      const to = (props.convertMap||{})[packet.chemicalId];
      if (to && to !== packet.chemicalId){
        // convert in-place for immediate visual feedback and spark effect at organ
        const src = (packet.dir>0) ? a : b;
        if (src){ addEffect(src.x, src.y, `${packet.chemicalId}→${to}`, getChem(to)?.color); }
        packet.chemicalId = to;
      }
    };
    // Determine source organ for this step
    const sourceOrgan = (packet.dir>0) ? a : b;
    applyFilterOut(sourceOrgan);
    // Reactors in endpoints can leak minor conversion along pipe
    if (a?.type==='reactor' || b?.type==='reactor'){
      const organ = a?.type==='reactor' ? a : b;
      const r = (organ.props?.recipe) || { from:'A', to:'B', rate:0.1 };
      if (packet.chemicalId === r.from){
        const convert = packet.concentration * (r.rate * 0.05); // gentle conversion in transit
        packet.concentration -= convert;
        // append a new packet alongside in the same direction (sanitized)
        const s = sanitizePacketSpec({ chemicalId: r.to, concentration: convert });
        if (s) conn.flow.push({ chemicalId: s.chemicalId, concentration: s.concentration, pos: packet.pos, dir: packet.dir });
      }
    }
    // Connector intrinsic behavior
  if (conn.type === 'flap' || conn.type === 'valve' || conn.type === 'flap-branch' || conn.type === 'valve-branch'){ // 'valve' kept as legacy alias
      const openness = conn.props?.openness ?? 0.5; // 0..1
      speedScale *= 0.2 + 0.8 * openness; // minimum flow
      // optionally clamp concentration to simulate throttling
      packet.concentration *= 0.98; // mild loss
    } else if (conn.type === 'membrane'){
      // Passive vs Active transport across membranes
      const allowTag = conn.props?.allowTag || 'nutrient';
      const allowIds = conn.props?.allowChemIds || [];
      // Blend connector permeability with global default for ease-of-use
      const gperm = clamp(getDesign().defaultMembranePerm ?? 0.6, 0, 1);
      let permeability = clamp(conn.props?.permeability ?? gperm, 0, 1); // general permeability
      // Nudge toward global default (does not override explicit values drastically)
      permeability = clamp((permeability*0.7 + gperm*0.3), 0, 1);
      const passiveOnly = !!conn.props?.passiveOnly; // if true, no active boost
      const activeBoost = clamp(conn.props?.activeBoost ?? 1.0, 1.0, 3.0); // speed multiplier when actively transported
      const activeLoss = clamp(conn.props?.activeLoss ?? 0.03, 0, 0.2); // models energy cost
      const allowedById = (allowIds.length>0 ? allowIds.includes(packet.chemicalId) : false);
      const allowedByTag = tags.includes(allowTag);
      const allowed = allowedById || allowedByTag;
      // Passive: everything is scaled by permeability; toxins/structural damped more
      let passMul = permeability;
      if (tags.includes('toxin') || tags.includes('structural')) passMul *= 0.6;
      // Active: if allowed, apply boost and small loss (ATP cost)
      if (allowed && !passiveOnly){ speedScale *= activeBoost; packet.concentration *= (1 - activeLoss); }
      // Apply passive gating
      speedScale *= passMul;
      if (!allowed){ packet.concentration *= Math.max(0, 0.95 - (1 - permeability)*0.4); }
      // Global bias: make nutrients/signals pass faster across membranes
      if (getDesign().passThroughBias){
        if (tags.includes('nutrient')) speedScale *= 1.1;
        if (tags.includes('signal')) speedScale *= 1.08;
      }
    } else if (conn.type === 'signal'){
      const boost = clamp(conn.props?.boost ?? 1.5, 1, 3);
      const loss = clamp(conn.props?.loss ?? 0.02, 0, 0.2);
      // Preferential speed for packets tagged 'signal'
      const isSignal = tags.includes('signal');
      speedScale *= isSignal ? (boost * 1.1) : boost;
      packet.concentration *= (1 - (isSignal ? loss*0.5 : loss));
    } else if (conn.type === 'double-tube'){
      // Higher throughput line – faster, minimal loss
      const mult = clamp(conn.props?.speedMult ?? 1.4, 1, 3);
      const loss = clamp(conn.props?.loss ?? 0.005, 0, 0.05);
      speedScale *= mult;
      packet.concentration *= (1 - loss);
    } else {
      // canal: default
    }
    // Tag-driven baseline behavior in pipes
    if (tags.includes('signal')) speedScale *= 1.15; // signaling diffuses faster
    if (tags.includes('structural')) speedScale *= 0.85; // heavier/viscous
    if (tags.includes('metabolic')) packet.concentration *= 0.995; // slight decay
    // Per-chemical visual-scripted props
    if (typeof cprops.speed === 'number' && isFinite(cprops.speed)){
      speedScale *= clamp(cprops.speed, 0.1, 3);
    }
    if (typeof cprops.decay === 'number' && isFinite(cprops.decay) && cprops.decay>0){
      const d = clamp(cprops.decay, 0, 1);
      packet.concentration *= (1 - d);
    }
    // Apply bubble effects if the connector crosses any bubble
  const ao = getOrganById(conn.srcId||conn.a), bo = getOrganById(conn.dstId||conn.b);
    if (ao && bo){
      for (const w of state.walls){
        if (segIntersectsCircle(ao.x,ao.y,bo.x,bo.y,w.x,w.y,w.r)){
          const wp = w.props||{};
          const kind = w.type || 'protect';
          // Determine whether packet is entering or exiting the bubble
          const aInside = Math.hypot(ao.x - w.x, ao.y - w.y) < w.r;
          const bInside = Math.hypot(bo.x - w.x, bo.y - w.y) < w.r;
          const movingAToB = packet.dir > 0;
          const entering = movingAToB ? (!aInside && bInside) : (!bInside && aInside);
          const exiting = movingAToB ? (aInside && !bInside) : (bInside && !aInside);
          if (kind === 'protect'){
            const allowedById = (wp.allowChemIds||[]).includes(packet.chemicalId);
            const allowedByTag = wp.allowTag ? tags.includes(wp.allowTag) : false;
            const permitted = allowedById || allowedByTag;
            if (!permitted){
              const perm = clamp(wp.permeability ?? 0.2, 0, 1);
              speedScale *= 0.3 + 0.7*perm;
              packet.concentration *= perm;
            }
          } else if (kind === 'absorb'){
            const tag = wp.targetTag || 'toxin';
            if (tags.includes(tag)) packet.concentration *= 0.9;
          } else if (kind === 'emit'){
            const rate = clamp(wp.rate ?? 0, 0, 1);
            const cid = (typeof wp.chemId==='string' && getChem(wp.chemId)) ? wp.chemId : null;
            if (cid && rate>0) conn.flow.push({ chemicalId: cid, concentration: rate*0.5, pos: packet.pos, dir: packet.dir });
          } else if (kind === 'excrete'){
            // Exocytosis-like behavior: exiting speeds nutrients; entering slows toxins
            if (exiting){ // exiting bubble
              if (tags.includes('nutrient')) speedScale *= 1.08;
              // small loss to environment when exiting
              packet.concentration *= 0.99;
            } else if (entering) {
              if (tags.includes('toxin')){ speedScale *= 0.85; packet.concentration *= 0.97; }
            }
          }
        }
      }
    }
    return { speedScale };
  }

  // ---------- Simulation ----------
  const sim = {
    // ephemeral containers populated per tick
    inbox: new Map(), // organId -> [packets]
    outbox: [], // { fromOrganId, chemicalId, concentration }
    pressures: new Map(), // organId -> pressure to add
    buffs: { chemSpeed: new Map(), organRate: new Map(), groupSpeed: new Map(), staminaRegen: new Map() },
    heat: new Map(), // organId -> accumulated heat delta this tick
  };

  function simCtx(){
    return {
      incoming(organId){ return sim.inbox.get(organId) || []; },
      emit(fromId, { chemicalId, concentration }){
        const s = sanitizePacketSpec({ chemicalId, concentration });
        if (!s) return; // drop invalid/zero packets
        sim.outbox.push({ fromId, chemicalId: s.chemicalId, concentration: s.concentration });
      },
      addPressure(organId, amount){ sim.pressures.set(organId, (sim.pressures.get(organId)||0) + amount); },
    };
  }

  function step(){
    state.tick++;
    // Initialize thermal envelopes if absent
    for (const o of state.organs){
      if (!o.thermal){
        o.thermal = { temperature:25, target:25, heatCapacity:10 };
      }
    }
  // Designer pre-step hook
  try { const dh = getDesign().hooks; if (dh?.onBeforeStep) dh.onBeforeStep(makeScenarioAPI(), state); } catch(e){ console.error('Designer onBeforeStep error', e); }
  // Scenario logic
  if (state.world?.mode === 'scenario-tree') treeScenarioStep();
  if (state.world?.mode === 'wild') wildScenarioStep();
  if (state.scenario?.id === 'dna') dnaScenarioStep();
  if (state.scenario?.hooks?.onStep){ try { state.scenario.hooks.onStep(makeScenarioAPI()); } catch (e) { console.error('Scenario onStep error', e); } }
  // age groups and organisms each tick
  for (const g of Object.values(state.groups||{})){ g.ageTicks = (g.ageTicks||0) + 1; }
  for (const o of Object.values(state.organisms||{})){ o.ageTicks = (o.ageTicks||0) + 1; if (o.mateCooldown>0) o.mateCooldown -= 1; }
    // Prepare per-tick exposures for groups (drive organism behavior)
    for (const [gid, g] of Object.entries(state.groups||{})){
      g._tickExposure = { nutrient:0, signal:0, toxin:0, structural:0 };
      if (!g.exposure) g.exposure = { nutrient:0, signal:0, toxin:0, structural:0 };
    }
    // Ambient nutrient swarm
    if (state.swarm.enabled){
      updateSwarm();
      if (Math.random() < 0.2){
        const chem = state.chemicals.find(c=> (c.tags||[]).includes('nutrient')) || state.chemicals[0];
        if (chem){
          const p = sampleSwarm();
          if (p){
            let best=null, bestD=1e9;
            for (const c of state.connectors){
              const a=getOrganById(c.srcId||c.a), b=getOrganById(c.dstId||c.b); if (!a||!b) continue;
              const t=nearestPointOnLine(a.x,a.y,b.x,b.y,p.x,p.y); const nx=a.x+(b.x-a.x)*t, ny=a.y+(b.y-a.y)*t;
              const d=Math.hypot(nx-p.x, ny-p.y); if (d<bestD){ bestD=d; best=c; }
            }
            if (best && bestD < 60){ best.flow.push({ chemicalId: chem.id, concentration: 0.04, pos: Math.random(), dir: Math.random()<0.5? -1:+1 }); }
          }
        }
      }
    }
  // 1) advance flows along connectors (add thermal diffusion by connector type)
    for (const conn of state.connectors){
      // base speed + pressure from source/dest organs
  const a = getOrganById(conn.srcId||conn.a), b = getOrganById(conn.dstId||conn.b);
  const pressureA = (sim.pressures.get(conn.srcId||conn.a)||0), pressureB = (sim.pressures.get(conn.dstId||conn.b)||0);
      const base = 0.02 + 0.02*(pressureA+pressureB);
  // If connector is closed/disabled, pause packets in place
  if (conn.props?.enabled === false) continue;
      for (const p of conn.flow){
        // apply connector effects derived from endpoints
        const eff = connectorEffects(conn, a, b, p);
        p.pos += p.dir * base * eff.speedScale;
    // Thermal adjustments: attach packet temp if missing
    if (p.temp === undefined) p.temp = 25;
  if (conn.type === 'membrane') p.temp += 0.05; // membranes warm
  else if (conn.type === 'flap' || conn.type === 'valve' || conn.type === 'flap-branch' || conn.type === 'valve-branch') p.temp -= 0.05; // flaps/valves cool
  else if (conn.type === 'double-tube') p.temp += 0.01; // slight frictional warm
    if (!Number.isFinite(p.temp)) p.temp = 25;
      }
    }
    // 1.5) organism movement (groups + ungrouped)
    if (state.movement.enabled){
      const dt = 1/60;
      const cx = state.bubble?.x||400, cy = state.bubble?.y||260, R = state.bubble?.radius||360;
      // Precompute group centroids and exposures for proximity-based influences
      const groupMeta = [];
      for (const [gid, g] of Object.entries(state.groups||{})){
        const members = (g.memberIds||[]).map(getOrganById).filter(o=>o && !o.locked && o.mobile!==false);
        if (!members.length) continue;
        let mx=0,my=0; for (const o of members){ mx+=o.x; my+=o.y; } mx/=members.length; my/=members.length;
        const ex = g.exposure || { nutrient:0, signal:0, toxin:0, structural:0 };
        const sumEx = Math.max(1e-6, ex.nutrient + ex.signal + ex.toxin + ex.structural);
        groupMeta.push({
          gid,
          mx, my,
          vx: g.vx||0, vy: g.vy||0,
          color: g.color||'#6ea8fe',
          nN: ex.nutrient / sumEx,
          nS: ex.signal / sumEx,
          nT: ex.toxin / sumEx,
          nR: ex.structural / sumEx,
        });
      }
      // Move groups + apply behavior, stamina, duplication
      for (const [gid, g] of Object.entries(state.groups||{})){
        g.ageTicks = (g.ageTicks||0) + 1;
        if (g.mateCooldown && g.mateCooldown>0) g.mateCooldown -= 1;
        const members = (g.memberIds||[]).map(getOrganById).filter(o=>o && !o.locked && o.mobile!==false);
        if (!members.length) continue;
        // centroid and radius
        let mx=0,my=0; for (const o of members){ mx+=o.x; my+=o.y; } mx/=members.length; my/=members.length;
        let rmax=0; for (const o of members){ const dx=o.x-mx, dy=o.y-my; rmax=Math.max(rmax, Math.hypot(dx,dy)+organRadius); }
  // behavior bias
  let bx = 0, by = 0;
  // exposure-informed modulation
  const ex = g.exposure || { nutrient:0, signal:0, toxin:0, structural:0 };
  const sumEx = Math.max(1e-6, ex.nutrient + ex.signal + ex.toxin + ex.structural);
  const nN = ex.nutrient / sumEx; // normalized nutrient exposure
  const nS = ex.signal / sumEx;
  const nT = ex.toxin / sumEx;
  const nR = ex.structural / sumEx; // rigidity/structural
        // proximity interactions (simple, emergent): attract to nutrient-rich, repel toxin-rich; align with nearby
        let alignAddX = 0, alignAddY = 0;
        let proxSpeedAccum = 0, proxSpeedW = 0;
        const me = groupMeta.find(m=>m.gid===gid);
        const dsgn = getDesign();
        for (const m of groupMeta){
          if (!me || m.gid === gid) continue;
          const dxn = m.mx - mx, dyn = m.my - my;
          const dist = Math.hypot(dxn, dyn);
          if (dist <= 1) continue;
          const senseR = Math.max(0, dsgn.senseRadius||280); if (!dsgn.enableProximity || dist > senseR) continue;
          // weight by proximity
          const w = Math.max(0, 1 - dist/senseR);
          // color similarity boosts cohesion slightly
          let colorBoost = 1.0;
          try {
            const A = hexToRgb(g.color||'#6ea8fe'), B = hexToRgb(m.color||'#6ea8fe');
            const cd = Math.hypot(A.r-B.r, A.g-B.g, A.b-B.b);
            if (cd < 60) colorBoost = 1.25; else if (cd < 120) colorBoost = 1.1;
          } catch {}
          // neighbor attractiveness: nutrient vs toxin balance
          const attract = (m.nN - m.nT) * 0.8 * colorBoost;
          if (attract !== 0){ bx += (dxn/dist) * w * attract; by += (dyn/dist) * w * attract; }
          // alignment within closer radius
          const aR = Math.max(0, dsgn.alignRadius||160);
          const aS = (dsgn.alignStrength==null ? 0.02 : dsgn.alignStrength);
          if (dist < aR){ alignAddX += (m.vx - (g.vx||0)) * aS * w; alignAddY += (m.vy - (g.vy||0)) * aS * w; }
          // speed modulation from neighbors' signals/toxins/rigidity
          proxSpeedAccum += w * (0.2*m.nS - 0.2*m.nT - 0.1*m.nR);
          proxSpeedW += w;
        }
        // mating bias: organism-level
        const selfOrg = ensureOrganismForGroup(gid);
        if (selfOrg?.autoReproduce){
          let nearest=null, bestD2=1e12;
          for (const [oid, org] of Object.entries(state.organisms||{})){
            if (oid === (selfOrg && Object.keys(state.organisms).find(k=>state.organisms[k]===selfOrg))) continue;
            // compat
            const ga=selfOrg.gender||'unknown', gb=org.gender||'unknown';
            const comp = (ga==='hermaphrodite' || gb==='hermaphrodite') || (ga==='male'&&gb==='female') || (ga==='female'&&gb==='male');
            if (!comp) continue;
            if (!organismHasRepro(selfOrg) || !organismHasRepro(org)) continue;
            if ((selfOrg.ageTicks||0) < 1000 || (org.ageTicks||0) < 1000) continue;
            if ((selfOrg.mateCooldown||0)>0 || (org.mateCooldown||0)>0) continue;
            const co = centroidOfOrganism(org);
            const dx = co.x - mx, dy = co.y - my; const d2 = dx*dx+dy*dy;
            if (d2 < bestD2){ bestD2=d2; nearest={ oid, org, dx, dy }; }
          }
          if (nearest){ const d = Math.hypot(nearest.dx, nearest.dy)||1; bx += nearest.dx/d; by += nearest.dy/d; }
          // occasional attempt to reproduce when very close
          if (nearest && bestD2 < (organRadius*organRadius*16)){
            const mateChanceBase = 0.05;
            const mateChance = clamp(mateChanceBase * (0.5 + 1.2*nN + 0.6*nS - 0.8*nT), 0.01, 0.2);
            if (Math.random() < mateChance){ reproduceOrganisms(selfOrg, nearest.org, gid); }
          }
        }
        if (g.behavior === 'seek' && state.swarm.enabled && state.swarm.particles.length){
          // bias toward nearest swarm particle
          let best=null, bestD=1e9; for (const p of state.swarm.particles){ const dx=p.x-mx, dy=p.y-my; const d2=dx*dx+dy*dy; if (d2<bestD){ bestD=d2; best=p; } }
          if (best){ const d = Math.hypot(best.x-mx, best.y-my)||1; const bias = clamp(0.6 + 0.8*nN - 0.6*nT, 0.2, 1.5); bx += ((best.x-mx)/d) * bias; by += ((best.y-my)/d) * bias; }
        } else if (g.behavior === 'avoid' && state.swarm.enabled && state.swarm.particles.length){
          let best=null, bestD=1e9; for (const p of state.swarm.particles){ const dx=p.x-mx, dy=p.y-my; const d2=dx*dx+dy*dy; if (d2<bestD){ bestD=d2; best=p; } }
          if (best){ const d = Math.hypot(best.x-mx, best.y-my)||1; const bias = clamp(0.6 + 0.8*nN - 0.6*nT, 0.2, 1.5); bx -= ((best.x-mx)/d) * bias; by -= ((best.y-my)/d) * bias; }
        }
  // wander + behavior (exposure reduces noise and scales bias)
        const noiseAmp = 6*dt * clamp(1 - 0.7*nS, 0.4, 1.2);
        const biasScale = clamp(0.6 + 0.8*nN - 0.6*nT, 0.2, 1.5);
  g.vx = (g.vx ?? (Math.random()-0.5)*20) + (Math.random()-0.5)*noiseAmp + bx*biasScale*8*dt + alignAddX;
  g.vy = (g.vy ?? (Math.random()-0.5)*20) + (Math.random()-0.5)*noiseAmp + by*biasScale*8*dt + alignAddY;
        g.vx *= 0.985; g.vy *= 0.985;
  const og = organismOfGroup(gid) || {};
  let dx = g.vx*dt * (og.speed||g.speed||1), dy = g.vy*dt * (og.speed||g.speed||1);
  // Group speed buff (Special organ) and exposure speed modulation
  const gsb = groupSpeedBuff(gid);
  const expSpeedMul = clamp(1 + 0.25*nN + 0.2*nS - 0.3*nT - 0.25*nR, 0.5, 1.5);
  const proxSpeedMul = 1 + clamp(proxSpeedAccum / Math.max(1e-6, proxSpeedW), -0.4, 0.4);
  dx *= gsb * expSpeedMul * proxSpeedMul; dy *= gsb * expSpeedMul * proxSpeedMul;
        // stay inside bubble
        const nx = mx + dx - cx, ny = my + dy - cy; const d = Math.hypot(nx,ny);
        if (d > R - rmax){ const ux=nx/(d||1), uy=ny/(d||1); const over = d - (R - rmax); dx -= ux*over; dy -= uy*over; g.vx*=-0.4; g.vy*=-0.4; }
        for (const o of members){ o.x += dx; o.y += dy; }
  // stamina: move cost and regen (nutrients/signal help, toxin/structural hurt)
  const spd = (og.speed||g.speed||1) * groupSpeedBuff(gid);
  const baseStam = (og.stamina!=null ? og.stamina : (g.stamina ?? 0.8));
  const regenBase = 0.0005 + 0.0005*(nN - nT) + 0.0002*nS - 0.0004*nR;
  const regen = regenBase * staminaRegenBuff(gid);
  const newStam = Math.max(0, Math.min(1, baseStam - 0.001*spd + regen));
  if (og && og.groupIds){ og.stamina = newStam; } else { g.stamina = newStam; }
        // duplication cooldown
        if (g.dupCooldown && g.dupCooldown>0) g.dupCooldown -= 1;
        // optional auto-duplicate
        if (g.autoDuplicate && g.stamina >= 0.95 && (!g.dupCooldown || g.dupCooldown<=0)){
          // small chance per step to avoid explosive growth — boosted by nutrient/signal, reduced by toxin
          const dupChanceBase = 0.02;
          const dupChance = clamp(dupChanceBase * (0.5 + 1.5*nN + 0.5*nS - 0.8*nT), 0.005, 0.15);
          if (Math.random() < dupChance) duplicateGroup(gid);
        }
      }
      // Move ungrouped
      for (const o of state.organs){
        if (o.groupId || o.locked || o.mobile===false) continue;
        if (o.vx===undefined){ o.vx=(Math.random()-0.5)*20; o.vy=(Math.random()-0.5)*20; }
        o.vx += (Math.random()-0.5)*6*dt; o.vy += (Math.random()-0.5)*6*dt;
        o.vx *= 0.985; o.vy *= 0.985; o.x += o.vx*dt; o.y += o.vy*dt;
        const dx=o.x-cx, dy=o.y-cy; const d=Math.hypot(dx,dy);
        if (d > R - organRadius){ const ux=dx/(d||1), uy=dy/(d||1); const over=d-(R-organRadius); o.x-=ux*over; o.y-=uy*over; o.vx*=-0.4; o.vy*=-0.4; }
      }
      // Gentle separation between different groups or ungrouped
      for (let i=0;i<state.organs.length;i++){
        const a = state.organs[i]; if (!a || a.locked || a.mobile===false) continue;
        for (let j=i+1;j<state.organs.length;j++){
          const b = state.organs[j]; if (!b || b.locked || b.mobile===false) continue;
          if (a.groupId && b.groupId && a.groupId===b.groupId) continue;
          const dx=a.x-b.x, dy=a.y-b.y; const d2=dx*dx+dy*dy; const minD=organRadius*2+6; const min2=minD*minD;
          if (d2>0 && d2<min2){ const d=Math.sqrt(d2)||1; const f=(minD-d)/minD*0.5; const ux=dx/d, uy=dy/d; a.x+=ux*f; a.y+=uy*f; b.x-=ux*f; b.y-=uy*f; }
        }
      }
      if ((state.tick % 12)===0){ for (const o of state.organs){ if (o.locked) continue; o.x=Math.round(o.x/GRID)*GRID; o.y=Math.round(o.y/GRID)*GRID; } }
    }
    // 2) deliver packets reaching ends into organ inbox (thermal compatibility)
    sim.inbox.clear(); sim.heat.clear();
    for (const conn of state.connectors){
      const remain = [];
      for (const p of conn.flow){
        if (p.pos <= 0 || p.pos >= 1){
          const into = p.pos <= 0 ? (conn.srcId||conn.a) : (conn.dstId||conn.b);
          const intoOrgan = getOrganById(into);
          if (!sim.inbox.has(into)) sim.inbox.set(into, []);
          const chem = getChem(p.chemicalId);
          if (!chem){ continue; }
          const pkt = { chemical: chem, concentration: p.concentration, temp: p.temp };
          // Apply organ temperature effects
          if (intoOrgan?.thermal){
            const tOrg = intoOrgan.thermal.temperature;
            const tol = chem.tempTolerance || { min:0, max:100, denature:120 };
            if (tOrg < tol.min) pkt.concentration *= 0.5; // slowed by cold
            else if (tOrg > tol.max) pkt.concentration *= 0.3; // partial denature
            if (tOrg > (tol.denature||200)){
              // Destroy or convert to residue
              if (chem.residueId){
                const rc = getChem(chem.residueId); if (rc) pkt.chemical = rc; pkt.concentration *= 0.4;
              } else {
                pkt.concentration = 0;
              }
            }
            // Heat exchange (organ gains heat from hot packets & vice-versa)
            if (Number.isFinite(pkt.temp)){
              const dT = pkt.temp - tOrg; // positive if packet hotter
              const exch = dT * 0.05 * pkt.concentration;
              sim.heat.set(into, (sim.heat.get(into)||0) + exch);
              pkt.temp -= dT * 0.3; // move 30% toward organ temp
            }
          }
          if (pkt.concentration > 1e-6) sim.inbox.get(into).push(pkt);
        } else remain.push(p);
      }
      conn.flow = remain;
    }
    // Track exposure per group and roll up to organisms (drives dynamic behavior)
    for (const [oid, packets] of sim.inbox.entries()){
      const organ = getOrganById(oid); const gid = organ?.groupId; if (!gid || !state.groups[gid]) continue;
      const g = state.groups[gid];
      for (const pkt of packets){
        const tags = pkt.chemical?.tags||[];
        if (tags.includes('nutrient')) g.nutrientIn = (g.nutrientIn||0) + pkt.concentration;
        if (g._tickExposure){
          if (tags.includes('nutrient')) g._tickExposure.nutrient += pkt.concentration;
          if (tags.includes('signal')) g._tickExposure.signal += pkt.concentration;
          if (tags.includes('toxin')) g._tickExposure.toxin += pkt.concentration;
          if (tags.includes('structural')) g._tickExposure.structural += pkt.concentration;
        }
      }
      if (g.organismId && state.organisms[g.organismId]){
        const org = state.organisms[g.organismId];
        for (const pkt of packets){ if ((pkt.chemical?.tags||[]).includes('nutrient')) org.nutrientIn = (org.nutrientIn||0) + pkt.concentration; }
      }
    }
    // Organ thermal relaxation & apply accumulated heat
    for (const o of state.organs){
      if (!o.thermal) continue;
      const delta = sim.heat.get(o.id) || 0;
      o.thermal.temperature += delta / Math.max(1, o.thermal.heatCapacity||10);
      // drift toward target
      o.thermal.temperature += (o.thermal.target - o.thermal.temperature) * 0.01;
      if (!Number.isFinite(o.thermal.temperature)) o.thermal.temperature = 25;
      // Overheat penalty on rate
      if (o.thermal.temperature > 90){
        const cur = sim.buffs.organRate.get(o.id) || 1; sim.buffs.organRate.set(o.id, cur * 0.6);
      }
    }
    // 2.25) aggregate exposures with decay -> persistent g.exposure used by behaviors
    {
    const decay = Math.max(0.5, Math.min(0.995, getDesign().exposureDecay||0.94)); // per-tick memory (closer to 1 = longer memory)
      for (const [gid, g] of Object.entries(state.groups||{})){
        const cur = g.exposure || { nutrient:0, signal:0, toxin:0, structural:0 };
        const inc = g._tickExposure || { nutrient:0, signal:0, toxin:0, structural:0 };
        g.exposure = {
          nutrient: (cur.nutrient || 0) * decay + (inc.nutrient || 0),
          signal: (cur.signal || 0) * decay + (inc.signal || 0),
          toxin: (cur.toxin || 0) * decay + (inc.toxin || 0),
          structural: (cur.structural || 0) * decay + (inc.structural || 0),
        };
        // reset tick bucket
        g._tickExposure = { nutrient:0, signal:0, toxin:0, structural:0 };
      }
    }
  // Designer post-step hook
  try { const dh = getDesign().hooks; if (dh?.onAfterStep) dh.onAfterStep(makeScenarioAPI(), state); } catch(e){ console.error('Designer onAfterStep error', e); }
  // 3) run organ abilities
  sim.outbox = []; sim.pressures = new Map(); sim.buffs = { chemSpeed: new Map(), organRate: new Map(), groupSpeed: new Map(), staminaRegen: new Map() };
    const ctx = simCtx();
    for (const organ of state.organs){
      const t = ORGAN_TYPES.find(t=>t.id===organ.type);
      if (t && typeof t.ability === 'function') t.ability(organ, ctx);
      // Run Mixed Abilities, if configured
      const mixer = organ?.props?.mixer;
      const parts = Array.isArray(mixer?.parts) ? mixer.parts : [];
      for (const p of parts){
        if (!p || p.enabled === false) continue;
        const pt = ORGAN_TYPES.find(x=>x.id===p.type);
        if (!pt || typeof pt.ability !== 'function') continue;
        // Execute part with its own props without mutating the base organ props permanently
        const orig = organ.props;
        try {
          organ.props = { ...(p.props||{}) };
          pt.ability(organ, ctx);
          // persist any changes the part made to its props
          p.props = { ...(organ.props||{}) };
        } catch (e) {
          console.error('Mixed ability error', e);
        } finally {
          organ.props = orig;
        }
      }
    }
    // 4) emit any produced packets to outgoing connectors (sanitized)
    for (const out of sim.outbox){
      const s = sanitizePacketSpec(out);
      if (!s) continue;
      for (const conn of state.connectors){
  if ((conn.srcId||conn.a)===out.fromId){ conn.flow.push({ chemicalId: s.chemicalId, concentration: s.concentration, pos: 0, dir:+1 }); }
  else if ((conn.dstId||conn.b)===out.fromId){ conn.flow.push({ chemicalId: s.chemicalId, concentration: s.concentration, pos: 1, dir:-1 }); }
      }
    }
    // 5) prune near-zero packets to avoid ghost visuals after conversions
    for (const conn of state.connectors){
      conn.flow = conn.flow.filter(p => (p.concentration||0) > 1e-6);
    }
  }

  // Build an explanatory subsystem inside the Sexual Reproductive System organ
  function buildReproSubsystem(repro){
    const sub = { organs: [], connectors: [] };
    function addSub(type, x, y, name, mutate){
      const o = { id: rndId('sub'), type, name: name||'', x, y, props: defaultPropsFor(type), locked: true };
      if (mutate) mutate(o);
      sub.organs.push(o); return o.id;
    }
    const cx = 0, cy = 0;
    // Gametogenesis -> Hormone Signal -> Fusion -> Waste
    const gm = addSub('custom', cx-2*GRID, cy, 'Gametogenesis', (o)=>{ o.props.color = '#88c0ff'; o.props.rules = [{ type:'emit', chemId:'A', amount:0.08 }]; });
  const hs = addSub('booster', cx, cy, 'Hormone Signal', (o)=>{ o.props.pressure = 0.8; });
    const fu = addSub('reactor', cx+2*GRID, cy, 'Fusion', (o)=>{ o.props.recipe = { from:'A', to:'B', rate:0.4 }; });
    const ex = addSub('sink', cx+4*GRID, cy, 'Excretion', (o)=>{ o.props.absorb = 0.9; });
    const sel = addSub('filter', cx, cy+2*GRID, 'Selection', (o)=>{ o.props.attenuation = { toxin:0.3, nutrient:1.0 }; });
  sub.connectors.push({ id: rndId('sconn'), srcId: gm, dstId: hs, type:'canal', props:{ enabled:true }, flow:[], pressure:0 });
  sub.connectors.push({ id: rndId('sconn'), srcId: hs, dstId: fu, type:'canal', props:{ enabled:true }, flow:[], pressure:0 });
  sub.connectors.push({ id: rndId('sconn'), srcId: fu, dstId: sel, type:'canal', props:{ enabled:true }, flow:[], pressure:0 });
  sub.connectors.push({ id: rndId('sconn'), srcId: sel, dstId: ex, type:'canal', props:{ enabled:true }, flow:[], pressure:0 });
    repro.props.subsystem = sub;
  }

  // ---------- Rendering ----------
  function worldToScreen(x, y){ return [ (x - camera.x) * camera.zoom, (y - camera.y) * camera.zoom ]; }

  function drawGrid(){
    const { width, height } = canvas;
    ctx.save();
    const aest = getAesthetics();
    // Background fill or gradient
    if (aest.backgroundGradient){
      const g = ctx.createLinearGradient(0,0,0,height);
      const base = themePalette().bg;
      g.addColorStop(0, base);
      g.addColorStop(1, state.ui.theme==='light' ? '#f4f7fc' : '#0c1122');
      ctx.fillStyle = g;
    } else {
      ctx.fillStyle = themePalette().bg;
    }
    ctx.fillRect(0,0,width,height);
    ctx.translate(-camera.x*camera.zoom, -camera.y*camera.zoom);
    ctx.scale(camera.zoom, camera.zoom);
    ctx.beginPath();
    const gridCol = themePalette().grid;
    // Apply grid opacity aesthetic
    try { const tmp = document.createElement('canvas'); } catch {}
    ctx.strokeStyle = gridCol.replace(/rgba\(([^)]+)\)/, (m, inner)=>{ const parts=inner.split(',').map(s=>s.trim()); const a=parseFloat(parts[3]||'1'); const na = Math.max(0,Math.min(1,a*getAesthetics().gridOpacity)); return `rgba(${parts[0]},${parts[1]},${parts[2]},${na})`; }) || gridCol;
    ctx.lineWidth = 1/camera.zoom;
    const startX = Math.floor(camera.x/GRID)*GRID - GRID*2;
    const startY = Math.floor(camera.y/GRID)*GRID - GRID*2;
    const endX = camera.x + width / camera.zoom + GRID*2;
    const endY = camera.y + height / camera.zoom + GRID*2;
    for (let x=startX; x<endX; x+=GRID){
      ctx.moveTo(x, startY); ctx.lineTo(x, endY);
    }
    for (let y=startY; y<endY; y+=GRID){
      ctx.moveTo(startX, y); ctx.lineTo(endX, y);
    }
    ctx.stroke();
    ctx.restore();
    // Vignette overlay
    if (getAesthetics().vignette){
      const g = ctx.createRadialGradient(width/2, height/2, Math.min(width,height)*0.4, width/2, height/2, Math.max(width,height)*0.7);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, state.ui.theme==='light'?'rgba(0,0,0,0.05)':'rgba(0,0,0,0.25)');
      ctx.fillStyle = g; ctx.fillRect(0,0,width,height);
    }
  }

  function draw(){
  ctx.clearRect(0,0,canvas.width,canvas.height);
    drawGrid();
    ctx.save();
    ctx.translate(-camera.x*camera.zoom, -camera.y*camera.zoom);
    ctx.scale(camera.zoom, camera.zoom);

    // bubble environment (background)
    if (state.bubble?.enabled){
      ctx.save();
      ctx.lineWidth = state.bubble.edgeWidth || 2;
      ctx.strokeStyle = state.bubble.edge || themePalette().bubbleEdge;
      ctx.fillStyle = (state.bubble.color || themePalette().bubbleFill);
      ctx.beginPath(); ctx.arc(state.bubble.x, state.bubble.y, state.bubble.radius, 0, TAU); ctx.stroke();
      ctx.restore();
    }

    // DNA scenario overlay (behind connectors/organs)
    if (state.scenario?.id === 'dna'){
      drawDNAScenarioOverlay();
    }
    // Scripted scenario overlay
    if (state.scenario?.hooks?.onDraw){
      try { state.scenario.hooks.onDraw(makeScenarioAPI(), ctx); } catch (e) { console.error('Scenario onDraw error', e); }
    }
    // Designer draw hook (always allowed)
    try { const dh = getDesign().hooks; if (dh?.onDraw) dh.onDraw(makeScenarioAPI(), ctx); } catch(e){ console.error('Designer onDraw error', e); }

    // connectors
    for (const c of state.connectors){
      if (!c) continue;
      const a = getOrganById(c.srcId||c.a), b = getOrganById(c.dstId||c.b);
      if (!a||!b) continue;
      ctx.lineWidth = connectorWidth;
      // Style by connector type
      let strokeCol = themePalette().connector;
      let dashSet = [];
      let addGlow = false;
      if (c.type === 'signal'){
        strokeCol = '#31c3ff';
        dashSet = [4,4];
        addGlow = true;
      } else if (c.type === 'membrane'){
        dashSet = [8,4];
      } else if (c.type === 'double-tube'){
        strokeCol = blendHexColors(themePalette().connector, '#ffffff', 0.15);
      }
      ctx.strokeStyle = strokeCol;
      const aest = getAesthetics();
      const curved = Math.max(0, Math.min(1, aest.connectorCurve||0));
      if (c.props?.enabled === false) ctx.setLineDash([6,6]);
      else if (dashSet.length) ctx.setLineDash(dashSet);
      if (addGlow){ ctx.save(); ctx.shadowColor = strokeCol; ctx.shadowBlur = 10; }
      const drawSingle = () => {
        ctx.beginPath();
        if (curved > 0){
          const mx = (a.x + b.x)/2, my = (a.y + b.y)/2;
          const dx = b.x - a.x, dy = b.y - a.y;
          const nx = -dy, ny = dx;
          const cx = mx + nx * curved * 0.25;
          const cy = my + ny * curved * 0.25;
          ctx.moveTo(a.x, a.y); ctx.quadraticCurveTo(cx, cy, b.x, b.y);
        } else {
          ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
        }
        ctx.stroke();
      };
      if (c.type === 'double-tube'){
        // draw exactly two parallel tubes (no layering) with rounded caps
        const dx = b.x - a.x, dy = b.y - a.y; const len = Math.hypot(dx,dy)||1;
        const ox = (-dy/len) * 4, oy = (dx/len) * 4; // lane offset
        const drawLane = (sx, sy) => {
          ctx.save();
          ctx.translate(sx, sy);
          ctx.lineCap = 'round';
          ctx.strokeStyle = strokeCol; ctx.lineWidth = connectorWidth + 1; drawSingle();
          ctx.restore();
        };
        drawLane(ox, oy);   // lane A
        drawLane(-ox, -oy); // lane B
      } else {
        drawSingle();
      }
      if (addGlow){ ctx.restore(); }
      if (c.props?.enabled === false) ctx.setLineDash([]);
      else if (dashSet.length) ctx.setLineDash([]);
      // draw flap visual in the middle of connector
      if (c.type === 'flap' || c.type === 'valve' || c.type === 'flap-branch' || c.type === 'valve-branch'){
        const mx = (a.x + b.x)/2, my = (a.y + b.y)/2;
        const ang = Math.atan2(b.y-a.y, b.x-a.x);
        const size = 6; // flap size
        ctx.save();
        ctx.translate(mx, my);
        ctx.rotate(ang);
        // draw a leaf-like epiglottis shape: a rounded triangle with a hinge
        ctx.fillStyle = blendHexColors(strokeCol, '#ffffff', 0.15);
        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(-size*0.2, 0);
        ctx.quadraticCurveTo(size*0.2, -size*0.9, size, 0);
        ctx.quadraticCurveTo(size*0.2, size*0.9, -size*0.2, 0);
        ctx.closePath();
        ctx.fill(); ctx.stroke();
        // hinge line to suggest the flap pivots and can close one direction
        ctx.beginPath();
        ctx.moveTo(-size*0.35, -size*0.5);
        ctx.lineTo(-size*0.35, size*0.5);
        ctx.stroke();
        ctx.restore();

        // optional center branch tube for branch variant
        if (c.type === 'flap-branch' || c.type === 'valve-branch'){
          const dx = b.x - a.x, dy = b.y - a.y; const L = Math.hypot(dx,dy)||1;
          const nx = (-dy / L), ny = (dx / L); // perpendicular normal
          const blen = Math.max(4, Math.min(64, c.props?.branchLength ?? 18));
          const bx = mx + nx * blen, by = my + ny * blen;
          ctx.save();
          ctx.lineCap = 'round';
          ctx.strokeStyle = strokeCol;
          ctx.lineWidth = connectorWidth + 0.5;
          ctx.beginPath();
          ctx.moveTo(mx, my);
          ctx.lineTo(bx, by);
          ctx.stroke();
          ctx.restore();
        }
      }

      // optional arrows
      if (aest.connectorArrows){
        const ang = Math.atan2(b.y-a.y, b.x-a.x);
        const len = 8; const w = 4;
        const drawArrow = (tx, ty) => {
          ctx.beginPath();
          ctx.moveTo(tx, ty);
          ctx.lineTo(tx - Math.cos(ang - 0.4)*len, ty - Math.sin(ang - 0.4)*len);
          ctx.lineTo(tx - Math.cos(ang + 0.4)*len, ty - Math.sin(ang + 0.4)*len);
          ctx.closePath(); ctx.fill();
        };
        ctx.fillStyle = strokeCol;
        if (c.type === 'double-tube'){
          const dx = b.x - a.x, dy = b.y - a.y; const L = Math.hypot(dx,dy)||1; const ox = (-dy/L) * 4, oy = (dx/L) * 4;
          drawArrow(b.x + ox, b.y + oy);
          drawArrow(b.x - ox, b.y - oy);
        } else {
          drawArrow(b.x, b.y);
        }
      }
      // packets
      for (const p of c.flow){
        const conc = cleanNumber(p.concentration, 0) || 0;
        if (conc <= 1e-6) continue; // skip very small/invisible packets
        const tpos = p.pos;
        let x = a.x + (b.x - a.x) * tpos;
        let y = a.y + (b.y - a.y) * tpos;
        if (c.type === 'double-tube'){
          const dx = b.x - a.x, dy = b.y - a.y; const len = Math.hypot(dx,dy)||1;
          const ox = (-dy/len) * 3, oy = (dx/len) * 3;
          // alternate lanes by direction for a simple visual separation
          if (p.dir > 0){ x += ox; y += oy; } else { x -= ox; y -= oy; }
        }
  const chem = getChem(p.chemicalId);
        const r = 4 + 3 * Math.sqrt(conc);
  ctx.fillStyle = chem?.color || '#ffffff';
        if (getAesthetics().packetGlow || (chem?.props?.glow === true)){
          ctx.save();
          ctx.shadowColor = chem?.color || '#fff';
          ctx.shadowBlur = 12;
          ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
          ctx.restore();
        } else {
          ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
        }
      }
    }

    // walls
    for (const w of state.walls){
    ctx.lineWidth = w.props?.width || 6;
    ctx.strokeStyle = w.props?.color || '#445';
    ctx.beginPath(); ctx.arc(w.x, w.y, w.r, 0, TAU); ctx.stroke();
    }

  // organs
    for (const o of state.organs){
      const t = ORGAN_TYPES.find(t=>t.id===o.type);
      // dynamic radius based on growth/size (defaults to 1)
      const r = Math.max(6, organRadius * (o.size || 1));
      ctx.fillStyle = (o.props?.color) || t?.color || '#999';
      ctx.strokeStyle = (state.ui.theme==='light'?'#e1e6f4':'#0b0e18');
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(o.x, o.y, r, 0, TAU); ctx.fill(); ctx.stroke();
      // system ring to make groups distinct
      if (o.groupId && state.groups[o.groupId]){
        ctx.strokeStyle = (state.groups[o.groupId].color || '#6ea8fe') + 'aa';
        ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(o.x, o.y, r+3, 0, TAU); ctx.stroke();
      }
      // glyphs for special types
      if (o.type==='excretor'){
        ctx.fillStyle = '#ffd27a'; ctx.beginPath(); ctx.arc(o.x+10, o.y-10, 4, 0, TAU); ctx.fill();
      }
      if (o.type==='crusher'){
        // draw a simple anvil/teeth icon inside
        ctx.save();
        ctx.translate(o.x, o.y);
        ctx.fillStyle = '#1f2937';
        ctx.beginPath();
        ctx.moveTo(-6, 4); ctx.lineTo(6, 4); ctx.lineTo(4, 8); ctx.lineTo(-4, 8); ctx.closePath(); ctx.fill();
        ctx.beginPath();
        ctx.moveTo(-6, -2); ctx.lineTo(0, -6); ctx.lineTo(6, -2); ctx.lineTo(0, 2); ctx.closePath(); ctx.fill();
        ctx.restore();
      }
      if (o.type==='isolator'){
        // wobbly inner membrane to show "alive" cells
        const wob = Math.max(0, o.props?.wobble || 0);
        const rr = Math.max(4, r - 6);
        ctx.strokeStyle = (state.ui.theme==='light'?'rgba(0,0,0,0.25)':'rgba(255,255,255,0.35)');
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        const N = 28;
        for (let i=0;i<=N;i++){
          const th = (i/N) * TAU;
          const amp = 1 + Math.sin(th*3 + (state.tick%1000)/50) * wob * 4;
          const rad = rr * amp;
          const px = o.x + Math.cos(th) * rad;
          const py = o.y + Math.sin(th) * rad;
          if (i===0) ctx.moveTo(px,py); else ctx.lineTo(px,py);
        }
        ctx.closePath(); ctx.stroke();
      }
      // labels: type and custom name
      if (getAesthetics().showLabels){
        ctx.fillStyle = themePalette().text;
        const ls = Math.max(0.5, Math.min(1.6, getAesthetics().labelScale||1));
        ctx.font = `${12*ls}px Segoe UI`;
        ctx.textAlign = 'center'; ctx.textBaseline='middle';
        ctx.fillText(o.name?.trim() ? o.name : (t?.name || o.type), o.x, o.y);
        if (o.name?.trim()){
          ctx.fillStyle = themePalette().textMuted; ctx.font = `${10*ls}px Segoe UI`; ctx.textBaseline='top';
          ctx.fillText(t?.name || o.type, o.x, o.y + r + 6);
        }
      }
      // goal: looking for mate (organism-level)
      if (o.groupId){
        const g = state.groups[o.groupId];
        const org = (g && g.organismId) ? state.organisms[g.organismId] : null;
        if (org?.autoReproduce){
          const mature = (org.ageTicks||0) >= 1000 && (org.mateCooldown||0) <= 0;
          if (mature && getAesthetics().showLabels){ ctx.fillStyle = '#ffd166'; ctx.font = '10px Segoe UI'; ctx.textAlign = 'center'; ctx.textBaseline='bottom'; ctx.fillText('looking for mate', o.x, o.y - r - 6); }
        }
      }
      if (state.selection && state.selection.type==='organ' && state.selection.id===o.id){
        ctx.strokeStyle = state.ui.theme==='light' ? '#2b59c3' : '#6ea8fe'; ctx.lineWidth = 2; ctx.setLineDash([6,4]);
        ctx.beginPath(); ctx.arc(o.x, o.y, r+5, 0, TAU); ctx.stroke(); ctx.setLineDash([]);
      }
    }

    // swarm particles (already in world space due to outer transform)
    if (state.swarm.enabled){
      for (const p of state.swarm.particles){
        const col = (p.chemicalId && getChem(p.chemicalId)?.color) || (state.ui.theme==='light'?'#2a4f9b':'#6ea8fe');
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(p.x, p.y, 2.5, 0, TAU); ctx.fill();
      }
    }

    // — Easter egg: a tiny fuchsia letter "G" hidden near the bubble edge; only visible when zoomed in
    try {
      const bx = state.bubble?.x ?? 420; const by = state.bubble?.y ?? 260; const br = state.bubble?.radius ?? 360;
      // tuck it at a consistent angle/offset inside the bubble
      const ang = 1.35; // radians; not cardinal to make it less obvious
      const r = Math.max(20, br - 24);
      const gx = bx + Math.cos(ang) * r;
      const gy = by + Math.sin(ang) * r;
      // fade in based on zoom so you have to zoom in to notice
      const z = camera.zoom;
      const alpha = Math.max(0, Math.min(1, (z - 1.6) / 0.8));
      if (alpha > 0){
        ctx.save();
        ctx.globalAlpha = 0.25 * alpha; // subtle
        ctx.fillStyle = '#ff00ff'; // fuchsia
        ctx.font = '14px Segoe UI';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('G', gx, gy);
        ctx.restore();
      }
    } catch {}

    // selection highlight for connectors
    if (state.selection && state.selection.type==='conn'){
      const c = state.connectors.find(x=>x.id===state.selection.id);
      if (c){
        const a = getOrganById(c.srcId||c.a), b = getOrganById(c.dstId||c.b);
        if (a && b){
          ctx.strokeStyle = state.ui.theme==='light' ? '#2b59c3' : '#6ea8fe'; ctx.globalAlpha = .6;
          if (c.type === 'double-tube'){
            const dx = b.x - a.x, dy = b.y - a.y; const L = Math.hypot(dx,dy)||1; const ox = (-dy/L) * 5, oy = (dx/L) * 5;
            ctx.lineWidth = 6; ctx.beginPath(); ctx.moveTo(a.x+ox, a.y+oy); ctx.lineTo(b.x+ox, b.y+oy); ctx.stroke();
            ctx.beginPath(); ctx.moveTo(a.x-ox, a.y-oy); ctx.lineTo(b.x-ox, b.y-oy); ctx.stroke();
          } else {
            ctx.lineWidth = 6; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
          }
          ctx.globalAlpha = 1;
        }
      }
    }
    // selection highlight for wall/bubble
    if (state.selection && state.selection.type==='wall'){
      const w = state.walls.find(x=>x.id===state.selection.id);
  if (w){ ctx.strokeStyle = state.ui.theme==='light' ? '#2b59c3' : '#6ea8fe'; ctx.lineWidth = 6; ctx.globalAlpha = .6; ctx.beginPath(); ctx.arc(w.x, w.y, w.r+4, 0, TAU); ctx.stroke(); ctx.globalAlpha=1; }
    }
    // hover highlight
    if (hover?.type==='organ'){
      const o = getOrganById(hover.id);
      if (o){ const r = Math.max(6, organRadius * (o.size || 1)); ctx.strokeStyle = (state.ui.theme==='light'?'#2b59c3aa':'#6ea8feaa'); ctx.lineWidth = 2; ctx.setLineDash([4,3]); ctx.beginPath(); ctx.arc(o.x,o.y,r+8,0,TAU); ctx.stroke(); ctx.setLineDash([]); }
    } else if (hover?.type==='conn'){
      const c = state.connectors.find(x=>x.id===hover.id);
      if (c){ const a=getOrganById(c.srcId||c.a), b=getOrganById(c.dstId||c.b); if (a && b){ ctx.strokeStyle= (state.ui.theme==='light'?'#2b59c388':'#6ea8fe88');
        if (c.type==='double-tube'){
          const dx = b.x - a.x, dy = b.y - a.y; const L = Math.hypot(dx,dy)||1; const ox = (-dy/L) * 4.5, oy = (dx/L) * 4.5;
          ctx.lineWidth=4; ctx.beginPath(); ctx.moveTo(a.x+ox,a.y+oy); ctx.lineTo(b.x+ox,b.y+oy); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(a.x-ox,a.y-oy); ctx.lineTo(b.x-ox,b.y-oy); ctx.stroke();
        } else { ctx.lineWidth=4; ctx.beginPath(); ctx.moveTo(a.x,a.y); ctx.lineTo(b.x,b.y); ctx.stroke(); }
      } }
    }

    // Debug polygon/circle outline for precise pick (ALT+H to toggle)
    if (debugHover && hover?.type==='organ'){
      const o = getOrganById(hover.id);
      if (o){
        ctx.save();
        ctx.strokeStyle = '#ffbf00';
        ctx.lineWidth = 2;
        if (Array.isArray(o.points) && o.points.length>=3){
          ctx.beginPath(); o.points.forEach((pt,i)=>{ if(i===0) ctx.moveTo(pt.x,pt.y); else ctx.lineTo(pt.x,pt.y); }); ctx.closePath(); ctx.stroke();
        } else {
          const r = Math.max(6, organRadius * (o.size || 1));
          ctx.beginPath(); ctx.arc(o.x,o.y,r,0,TAU); ctx.stroke();
        }
        ctx.restore();
      }
    }

    // group labels
    if (getAesthetics().showLabels){
      for (const [gid, g] of Object.entries(state.groups||{})){
        const members = (g.memberIds||[]).map(getOrganById).filter(Boolean);
        if (!members.length) continue;
        let mx=0,my=0; for (const o of members){ mx+=o.x; my+=o.y; } mx/=members.length; my/=members.length;
    ctx.fillStyle = g.color || (state.ui.theme==='light' ? '#2b59c3' : '#6ea8fe');
        ctx.globalAlpha = 0.8; ctx.font = '11px Segoe UI'; ctx.textAlign='center'; ctx.textBaseline='top';
  // Offset label below average radius; approximate with base organRadius
  ctx.fillText(g.name || gid, mx, my + organRadius + 10);
        ctx.globalAlpha = 1;
      }
    }

    // marquee rectangle
    if (marquee){
      const x1 = Math.min(marquee.x1, marquee.x2), x2 = Math.max(marquee.x1, marquee.x2);
      const y1 = Math.min(marquee.y1, marquee.y2), y2 = Math.max(marquee.y1, marquee.y2);
      ctx.save();
      ctx.translate(-camera.x*camera.zoom, -camera.y*camera.zoom);
      ctx.scale(camera.zoom, camera.zoom);
  ctx.strokeStyle = (state.ui.theme==='light'?'#2b59c3aa':'#6ea8feaa'); ctx.lineWidth = 2; ctx.setLineDash([6,4]);
      ctx.strokeRect(x1, y1, x2-x1, y2-y1);
      ctx.restore();
    }

    // transient effects (sparks)
    for (const fx of state.effects){
      const a = 1 - (fx.age / fx.life);
      if (a <= 0) continue;
      ctx.save();
      ctx.translate(-camera.x*camera.zoom, -camera.y*camera.zoom);
      ctx.scale(camera.zoom, camera.zoom);
      ctx.globalAlpha = a;
      ctx.fillStyle = fx.color || '#fff';
      ctx.font = '10px Segoe UI';
      ctx.textAlign = 'left'; ctx.textBaseline='bottom';
      ctx.fillText(fx.text || '', fx.x + 10, fx.y - 10);
      ctx.beginPath(); ctx.arc(fx.x, fx.y, 6*(a), 0, TAU); ctx.fill();
      ctx.restore();
    }
    ctx.restore();

    // HUD
  {
    let extra = '';
    if (state.scenario?.id === 'dna'){
      const d = state.scenario.data || {};
      const len = d.templateLeft?.length||0;
      const prog = Math.floor(d.progress||0);
      const pct = len? Math.min(100, Math.max(0, (prog/len)*100)).toFixed(0) : '0';
      extra = ` | DNA ${prog}/${len} (${pct}%)`;
    }
    if (state.scenario?.hooks?.onHud){
      try { const hudExtra = state.scenario.hooks.onHud(makeScenarioAPI()); if (hudExtra) extra += ` | ${String(hudExtra)}`; } catch (e){ console.error('Scenario onHud error', e); }
    }
    // Designer HUD
    try { const dh = getDesign().hooks; if (dh?.onHud){ const t = dh.onHud(makeScenarioAPI()); if (t) extra += ` | ${String(t)}`; } } catch(e){ console.error('Designer onHud error', e); }
    // Exposure debug for selected organ/organism
    try {
      let exp = null;
      if (state.selection?.type === 'organ'){
        const o = getOrganById(state.selection.id);
        if (o?.groupId && state.groups[o.groupId]) exp = state.groups[o.groupId].exposure;
      } else if (state.selection?.type === 'organism'){
        const org = state.organisms?.[state.selection.id];
        const gid = (org?.groupIds||[])[0];
        if (gid && state.groups[gid]) exp = state.groups[gid].exposure;
      }
      if (exp){
        const n = (v)=> (isFinite(v)? v:0);
        extra += ` | exp N:${n(exp.nutrient).toFixed(2)} S:${n(exp.signal).toFixed(2)} T:${n(exp.toxin).toFixed(2)} R:${n(exp.structural).toFixed(2)}`;
      }
    } catch {}
    hud.textContent = `${state.bodyName} — tick:${state.tick} | organisms:${Object.keys(state.organisms||{}).length} | systems:${Object.keys(state.groups||{}).length} | nodes:${state.organs.length} | conns:${state.connectors.length} | tool:${state.tools.current}${extra}`;
  }

  // Render overlay for DNA scenario
  function drawDNAScenarioOverlay(){
    const sc = state.scenario; if (!sc || sc.id !== 'dna') return;
    const d = sc.data || {};
    const cx = state.bubble?.x || 520, cy = (state.bubble?.y||320);
    const baseW = 12; // horizontal spacing per base
    const laneGap = 26; // gap between template rails
    const labelGap = 18;
    const leftY = cy - laneGap;
    const rightY = cy + laneGap;
    const len = d.templateLeft?.length || 0;
    const prog = Math.min(len, Math.max(0, Math.floor(d.progress||0)));
    const startX = cx - Math.floor(len/2)*baseW;
    // helper colors per base
    function baseColor(b){
      if (b==='A') return '#ffd166';
      if (b==='T') return '#f94144';
      if (b==='G') return '#577590';
      if (b==='C') return '#43aa8b';
      return state.ui.theme==='light'?'#444':'#bbb';
    }
    // ladder backbones
    ctx.save();
    ctx.lineWidth = 3;
    ctx.strokeStyle = state.ui.theme==='light'?'#9fb7ff66':'#1f2f5aaa';
    ctx.beginPath(); ctx.moveTo(startX-10, leftY); ctx.lineTo(startX+len*baseW+10, leftY); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(startX-10, rightY); ctx.lineTo(startX+len*baseW+10, rightY); ctx.stroke();
    // base pairs as tick marks up to fork
    for (let i=0;i<len;i++){
      const x = startX + i*baseW;
      const open = (i <= prog);
      if (!open){
        // zipped region ahead of fork as faint
        ctx.strokeStyle = state.ui.theme==='light'?'#9fb7ff44':'#1e274444';
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(x, leftY); ctx.lineTo(x, rightY); ctx.stroke();
        continue;
      }
      // opened region, show bases on rails
      const bl = d.templateLeft?.[i] || 'A';
      const br = d.templateRight?.[i] || 'T';
      // left base
      ctx.fillStyle = baseColor(bl);
      ctx.beginPath(); ctx.arc(x, leftY, 4, 0, TAU); ctx.fill();
      // right base
      ctx.fillStyle = baseColor(br);
      ctx.beginPath(); ctx.arc(x, rightY, 4, 0, TAU); ctx.fill();
      // hydrogen bond dotted
      ctx.setLineDash([3,3]); ctx.strokeStyle = state.ui.theme==='light'?'#aab7d188':'#44506c88'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, leftY+5); ctx.lineTo(x, rightY-5); ctx.stroke(); ctx.setLineDash([]);
    }
    // replication fork marker
    const forkX = startX + prog*baseW;
    ctx.fillStyle = '#31c3ff';
    ctx.beginPath(); ctx.moveTo(forkX, cy); ctx.lineTo(forkX-12, leftY-12); ctx.lineTo(forkX-12, rightY+12); ctx.closePath(); ctx.globalAlpha=0.25; ctx.fill(); ctx.globalAlpha=1;
    // helicase puck
    ctx.fillStyle = '#ff9f1c';
    ctx.beginPath(); ctx.arc(forkX-8, cy, 8 + 2*Math.sin((state.tick%1000)/20), 0, TAU); ctx.fill();
    // Leading strand (continuous along top rail)
    const lead = d.leading || '';
    for (let i=0;i<lead.length;i++){
      const x = startX + i*baseW;
      const b = lead[i];
      ctx.fillStyle = baseColor(b);
      ctx.beginPath(); ctx.arc(x, leftY - labelGap, 3, 0, TAU); ctx.fill();
      // small connector
      ctx.strokeStyle = ctx.fillStyle; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, leftY-4); ctx.lineTo(x, leftY - labelGap + 4); ctx.stroke();
    }
    // Lagging primers and fragments (bottom)
    const spacing = Math.max(4, d.primerEvery|0);
    const frags = d.laggingFragments || [];
    // primers at fragment starts
    ctx.fillStyle = '#90be6d';
    for (const f of frags){
      const x = startX + (f.start|0)*baseW;
      ctx.beginPath(); ctx.rect(x-3, rightY + 8, 6, 6); ctx.fill();
    }
    // growing fragments (draw as small circles downward)
    for (const f of frags){
      for (let j=0;j<f.seq.length;j++){
        const idx = (f.start - j);
        const x = startX + idx*baseW;
        const b = f.seq[j];
        ctx.fillStyle = baseColor(b);
        ctx.beginPath(); ctx.arc(x, rightY + labelGap, 3, 0, TAU); ctx.fill();
        ctx.strokeStyle = ctx.fillStyle; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, rightY+4); ctx.lineTo(x, rightY + labelGap - 4); ctx.stroke();
      }
    }
    // ligated joined string overlay (thin ribbon along bottom)
    const joined = d.joinedLagging || '';
    if (joined.length){
      ctx.lineWidth = 2; ctx.setLineDash([6,3]);
      ctx.strokeStyle = state.ui.theme==='light'?'#2a9d8f':'#2a9d8f';
      ctx.beginPath();
      for (let i=0;i<joined.length;i++){
        const x = startX + i*baseW;
        const y = rightY + labelGap;
        if (i===0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke(); ctx.setLineDash([]);
    }
    // labels
    if (getAesthetics().showLabels){
      ctx.fillStyle = themePalette().textMuted; ctx.font = '11px Segoe UI'; ctx.textAlign='center';
      ctx.fillText("template (5'→3')", startX - 60, leftY - 10);
      ctx.fillText('leading strand', startX - 60, leftY - labelGap - 8);
      ctx.fillText("template (3'→5')", startX - 60, rightY + 12);
      ctx.fillText('lagging (Okazaki)', startX - 60, rightY + labelGap + 12);
    }
    ctx.restore();
  }

    // pending connect line
    if (state.tools.current===Tools.CONNECT && state.pendingConnect.fromId){
      const a = getOrganById(state.pendingConnect.fromId);
      if (a){
        ctx.save();
        ctx.translate(-camera.x*camera.zoom, -camera.y*camera.zoom);
        ctx.scale(camera.zoom, camera.zoom);
        ctx.strokeStyle = '#6ea8fe88'; ctx.lineWidth = 2; ctx.setLineDash([6,6]);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(mouse.worldX, mouse.worldY); ctx.stroke();
        ctx.setLineDash([]); ctx.restore();
      }
    }
    // pending wall preview
      // pending bubble preview
    if (state.tools.current===Tools.WALL && state.pendingWall.from){
      ctx.save();
      ctx.translate(-camera.x*camera.zoom, -camera.y*camera.zoom);
      ctx.scale(camera.zoom, camera.zoom);
        ctx.strokeStyle = '#6ea8fe88'; ctx.lineWidth = 3; ctx.setLineDash([6,6]);
        const r = Math.hypot(mouse.worldX - state.pendingWall.from.x, mouse.worldY - state.pendingWall.from.y);
        ctx.beginPath(); ctx.arc(state.pendingWall.from.x, state.pendingWall.from.y, r, 0, TAU); ctx.stroke();
      ctx.setLineDash([]); ctx.restore();
    }
    // Cinematic HUD overlay (letterbox bars)
    if (getAesthetics().cinematic){
      ctx.save();
      ctx.setTransform(1,0,0,1,0,0);
      const h = canvas.height;
      const bar = Math.max(10, Math.floor(h * 0.08));
      ctx.fillStyle = 'rgba(0,0,0,0.25)';
      ctx.fillRect(0, 0, canvas.width, bar);
      ctx.fillRect(0, h - bar, canvas.width, bar);
      ctx.restore();
    }
  }

  // advance effect ages each frame
  function tickEffects(dt){
    for (const fx of state.effects){ fx.age += dt; }
    state.effects = state.effects.filter(fx => fx.age < fx.life);
  }

  // Effects utilities
  function addEffect(x, y, text, color){
    state.effects.push({ x, y, text, color: color||'#fff', age: 0, life: 0.7 });
  }

  // ---------- Swarm ----------
  function pickAmbientChemId(){
    try{
      const list = state.chemicals || [];
      if (!list.length) return null;
      let total = 0; const weights = [];
      const dist = (state.swarm && state.swarm.dist) || {};
      for (const c of list){ const w = Math.max(0, Number(dist[c.id] ?? 1)); weights.push([c.id, w]); total += w; }
      if (!(total > 0)) return list[0]?.id || null;
      let r = Math.random() * total;
  for (const [id,w] of weights){ if (r <= w) return getChem(id)? id : null; r -= w; }
  return getChem(weights[weights.length-1][0]) ? weights[weights.length-1][0] : null;
    } catch { return null; }
  }
  function ensureSwarm(){
    const density = (state.swarm?.density ?? (getAesthetics().swarmDensity||1));
    const target = Math.max(0, Math.floor(120 * density));
    while (state.swarm.particles.length < target){
      const angle = Math.random()*TAU;
      const r = (state.bubble?.radius || 360) * Math.sqrt(Math.random());
      const x = (state.bubble?.x||400) + Math.cos(angle)*r;
      const y = (state.bubble?.y||260) + Math.sin(angle)*r;
  const chemicalId = pickAmbientChemId();
  state.swarm.particles.push({ x, y, vx: (Math.random()-0.5)*20, vy: (Math.random()-0.5)*20, t: Math.random()*1000, chemicalId: chemicalId || undefined });
    }
    // Trim if over target
    if (state.swarm.particles.length > target){
      state.swarm.particles.length = target;
    }
  }
  function updateSwarm(){
    ensureSwarm();
    const cx = state.bubble?.x||400, cy = state.bubble?.y||260, R = state.bubble?.radius||360;
    const dt = 1/60;
    for (const p of state.swarm.particles){
      p.t += dt;
      const ax = Math.sin(p.t*0.9 + p.x*0.01)*5;
      const ay = Math.cos(p.t*0.7 + p.y*0.012)*5;
      p.vx += ax*dt; p.vy += ay*dt;
      p.vx *= 0.99; p.vy *= 0.99;
      p.x += p.vx*dt; p.y += p.vy*dt;
      const dx = p.x - cx, dy = p.y - cy; const d = Math.hypot(dx,dy);
      if (d > R){ const nx = dx/d, ny = dy/d; const over = d - R; p.x -= nx*over; p.y -= ny*over; p.vx *= -0.5; p.vy *= -0.5; }
    }
  }
  function sampleSwarm(){ if (!state.swarm.particles.length) return null; return state.swarm.particles[Math.floor(Math.random()*state.swarm.particles.length)]; }

  // ---------- Inspector ----------
  function updateInspector(){
    const sel = state.selection;
    inspector.innerHTML = '';
  if (!sel){
    // world settings
  const w = state.world || (state.world = { mode:'build', buildLocked:false, mutations:{ enabled:true, rate:1 } });
    const wc = html(`<div class="card" style="margin:.25rem 0;padding:.5rem;">
      <div class="prop"><label>World</label><div class="row"><span class="muted">Mode</span><div class="chip">${w.mode}${w.buildLocked?' (locked)':''}</div><span class="muted" style="margin-left:auto"></span>
        <select id="theme-select" style="width:160px"><option value="light">Light</option><option value="dark">Dark</option><option value="organs">Internal Organs</option></select>
      </div></div>
      <div class="prop"><label>Mutations</label><label><input id="wm-en" type="checkbox" ${w.mutations?.enabled!==false?'checked':''}/> enabled</label></div>
      <div class="prop"><label>Mutation Rate</label><input id="wm-rate" type="range" min="0" max="3" step="0.1" value="${w.mutations?.rate??1}"><div class="muted">${(w.mutations?.rate??1).toFixed(1)}x</div></div>
      <div class="prop"><label>Spawn Complexity</label><input id="wcomp" type="range" min="1" max="5" step="1" value="${w.spawnComplexity||1}"><div class="muted">${w.spawnComplexity||1}</div></div>
  <div class="prop"><div class="row"><button id="open-templates" class="tool">Templates…</button><button id="open-designer" class="tool">Designer…</button><span style="flex:1 0 8px"></span><button id="exit-title" class="secondary">Exit to Title</button></div></div>
    </div>`);
    inspector.appendChild(wc);
  wc.querySelector('#wm-en').onchange = (e)=>{ w.mutations = { ...(w.mutations||{}), enabled: !!e.target.checked }; };
  wc.querySelector('#open-templates').onclick = ()=> openTemplateGallery();
  wc.querySelector('#open-designer').onclick = ()=> openDesigner();
  const selTheme = wc.querySelector('#theme-select'); selTheme.value = (state.ui.theme||'light');
  selTheme.onchange = ()=>{ applyTheme(selTheme.value); markDirty(); };
  wc.querySelector('#wm-rate').oninput = (e)=>{ const v=parseFloat(e.target.value)||1; w.mutations = { ...(w.mutations||{}), rate: v }; wc.querySelector('.muted').textContent = `${v.toFixed(1)}x`; };
  wc.querySelector('#wcomp').oninput = (e)=>{ const v=parseInt(e.target.value)||1; w.spawnComplexity = Math.max(1, Math.min(5, v)); e.target.parentElement.querySelector('.muted').textContent = `${w.spawnComplexity}`; };
    wc.querySelector('#exit-title').onclick = ()=> goToTitleScreen();
    // Aesthetics controls
    const aest = getAesthetics();
    const ac = html(`<div class="card" style="margin:.25rem 0;padding:.5rem;">
      <div class="prop"><label>Aesthetics</label><div class="muted">Tune visuals to change the vibe.</div></div>
      <div class="prop"><label>Background Gradient</label><input id="ae-bg" type="checkbox" ${aest.backgroundGradient?'checked':''}></div>
      <div class="prop"><label>Vignette</label><input id="ae-vg" type="checkbox" ${aest.vignette?'checked':''}></div>
      <div class="prop"><label>Grid Opacity</label><input id="ae-go" type="range" min="0" max="2" step="0.05" value="${aest.gridOpacity}"><div class="muted">${aest.gridOpacity.toFixed(2)}×</div></div>
      <div class="prop"><label>Connector Curve</label><input id="ae-cc" type="range" min="0" max="1" step="0.05" value="${aest.connectorCurve}"><div class="muted">${aest.connectorCurve.toFixed(2)}</div></div>
      <div class="prop"><label>Connector Arrows</label><input id="ae-ca" type="checkbox" ${aest.connectorArrows?'checked':''}></div>
      <div class="prop"><label>Packet Glow</label><input id="ae-pg" type="checkbox" ${aest.packetGlow?'checked':''}></div>
      <div class="prop"><label>Label Scale</label><input id="ae-ls" type="range" min="0.6" max="1.6" step="0.05" value="${aest.labelScale}"><div class="muted">${aest.labelScale.toFixed(2)}×</div></div>
      <div class="prop"><label>Show Labels</label><input id="ae-sl" type="checkbox" ${aest.showLabels?'checked':''}></div>
      <div class="prop"><label>Swarm Density</label><input id="ae-sd" type="range" min="0.2" max="2" step="0.1" value="${aest.swarmDensity}"><div class="muted">${aest.swarmDensity.toFixed(1)}×</div></div>
      <div class="prop"><label>Cinematic HUD</label><input id="ae-cm" type="checkbox" ${aest.cinematic?'checked':''}></div>
    </div>`);
    inspector.appendChild(ac);
    ac.querySelector('#ae-bg').onchange = (e)=>{ aest.backgroundGradient = !!e.target.checked; markDirty(); };
    ac.querySelector('#ae-vg').onchange = (e)=>{ aest.vignette = !!e.target.checked; markDirty(); };
    ac.querySelector('#ae-go').oninput = (e)=>{ aest.gridOpacity = parseFloat(e.target.value)||1; e.target.parentElement.querySelector('.muted').textContent = `${aest.gridOpacity.toFixed(2)}×`; markDirty(); };
    ac.querySelector('#ae-cc').oninput = (e)=>{ aest.connectorCurve = parseFloat(e.target.value)||0; e.target.parentElement.querySelector('.muted').textContent = `${aest.connectorCurve.toFixed(2)}`; markDirty(); };
    ac.querySelector('#ae-ca').onchange = (e)=>{ aest.connectorArrows = !!e.target.checked; markDirty(); };
    ac.querySelector('#ae-pg').onchange = (e)=>{ aest.packetGlow = !!e.target.checked; markDirty(); };
    ac.querySelector('#ae-ls').oninput = (e)=>{ aest.labelScale = parseFloat(e.target.value)||1; e.target.parentElement.querySelector('.muted').textContent = `${aest.labelScale.toFixed(2)}×`; markDirty(); };
    ac.querySelector('#ae-sl').onchange = (e)=>{ aest.showLabels = !!e.target.checked; markDirty(); };
    ac.querySelector('#ae-sd').oninput = (e)=>{ aest.swarmDensity = parseFloat(e.target.value)||1; e.target.parentElement.querySelector('.muted').textContent = `${aest.swarmDensity.toFixed(1)}×`; markDirty(); };
    ac.querySelector('#ae-cm').onchange = (e)=>{ aest.cinematic = !!e.target.checked; markDirty(); };
    const b = state.bubble || (state.bubble = {});
    inspector.appendChild(html(`<div class="prop"><label>Body Bubble</label><label><input id="b-en" type="checkbox" ${b.enabled!==false?'checked':''}/> Enabled</label></div>`));
    const be = inspector.querySelector('#b-en'); be.onchange = (e)=>{ b.enabled = !!e.target.checked; };
    inspector.appendChild(html(`<div class="prop"><label>Center</label><div class="row"><input id="bx" type="number" value="${b.x||400}"><input id="by" type="number" value="${b.y||260}"></div></div>`));
    inspector.appendChild(html(`<div class="prop"><label>Radius</label><input id="br" type="range" min="100" max="1000" step="10" value="${b.radius||360}"><div class="muted">${(b.radius||360).toFixed(0)}</div></div>`));
    inspector.appendChild(html(`<div class="prop"><label>Ambient</label><div class="row"><input id="bc" value="${b.chemId||'A'}" placeholder="Chem ID"><input id="brt" type="range" min="0" max="0.2" step="0.005" value="${b.rate||0}"></div><div class="muted">Rate ${(b.rate||0).toFixed(3)} per tick</div></div>`));
    inspector.appendChild(html(`<div class="prop"><label>Style</label><div class="row"><input id="bedge" type="color" value="${/^#([0-9a-f]{6})$/i.test(b.edge||'#446')?(b.edge||'#446'):'#444444'}"><input id="bcol" type="color" value="${/^#([0-9a-f]{6})$/i.test(b.color||'#1a1f33')?(b.color||'#1a1f33'):'#222222'}"></div></div>`));
    // Custom mode: swarm controls
    if (state.world?.mode === 'custom'){
      const sc = html(`<div class="card" style="margin:.25rem 0;padding:.5rem;">
        <div class="prop"><label>Ambient Particles</label><label><input id="sw-en" type="checkbox" ${state.swarm.enabled?'checked':''}/> Enabled</label></div>
        <div class="prop"><label>Ambient Density</label><input id="sw-den" type="range" min="0" max="2" step="0.05" value="${state.swarm.density??1}"><div class="muted">${(state.swarm.density??1).toFixed(2)}×</div></div>
        <div class="prop"><label>Chemical Rarity</label><div id="sw-rows"></div><div class="muted">Higher weight = more common. 0 = never spawns.</div></div>
      </div>`);
      inspector.appendChild(sc);
      sc.querySelector('#sw-en').onchange = (e)=>{ state.swarm.enabled = !!e.target.checked; markDirty(); };
      sc.querySelector('#sw-den').oninput = (e)=>{ state.swarm.density = parseFloat(e.target.value)||0; e.target.parentElement.querySelector('.muted').textContent = `${(state.swarm.density).toFixed(2)}×`; markDirty(); };
      const rows = sc.querySelector('#sw-rows');
      rows.style.display='grid'; rows.style.gap='.25rem';
      const dist = state.swarm.dist || (state.swarm.dist = {});
      (state.chemicals||[]).forEach(c=>{
        const w = Number(dist[c.id] ?? 1);
        const row = html(`<div class="row" style="align-items:center;gap:6px;"><span class="badge" style="border-color:${c.color};color:${c.color}">${c.id}</span><div style="flex:1 0 auto">${c.name||''}</div><input type="number" step="0.1" min="0" style="width:80px" value="${w}"></div>`);
        const input = row.querySelector('input');
        input.onchange = (e)=>{ const v = Math.max(0, parseFloat(e.target.value)||0); dist[c.id]=v; };
        rows.appendChild(row);
      });
    }
    const bx = inspector.querySelector('#bx'), by = inspector.querySelector('#by'), br = inspector.querySelector('#br');
    const bc = inspector.querySelector('#bc'), brt = inspector.querySelector('#brt');
    const bedge = inspector.querySelector('#bedge'), bcol = inspector.querySelector('#bcol');
    bx.onchange = ()=>{ b.x = parseFloat(bx.value)||b.x; };
    by.onchange = ()=>{ b.y = parseFloat(by.value)||b.y; };
    br.oninput = ()=>{ b.radius = parseFloat(br.value)||b.radius; br.parentElement.querySelector('.muted').textContent = `${b.radius.toFixed(0)}`; };
    bc.onchange = ()=>{ b.chemId = bc.value; };
    brt.oninput = ()=>{ b.rate = parseFloat(brt.value)||0; brt.parentElement.parentElement.querySelector('.muted').textContent = `Rate ${(b.rate||0).toFixed(3)} per tick`; };
    bedge.onchange = ()=>{ b.edge = bedge.value; };
    bcol.onchange = ()=>{ b.color = bcol.value; };
    return;
  }
  if (sel.type==='organ'){
      const o = getOrganById(sel.id); const t = ORGAN_TYPES.find(t=>t.id===o.type);
  // Organism + System sections if applicable
  if (o.groupId && state.groups[o.groupId]){
    const g = state.groups[o.groupId];
    const org = ensureOrganismForGroup(o.groupId);
    // Organism card
    const oc = html(`<div class="card" style="margin:.25rem 0;padding:.5rem;">
      <div class="prop"><label>Organism</label><div class="chip">${org.name} <span class="badge" style="margin-left:.4rem;border-color:${org.color};color:${org.color}">${g.organismId}</span></div></div>
      <div class="prop"><label>Name</label><input id="oname" value="${org.name}"></div>
      <div class="prop"><label>Color</label><input id="ocol" type="color" value="${/^#([0-9a-f]{6})$/i.test(org.color||'#6ea8fe')?(org.color||'#6ea8fe'):'#6ea8fe'}"></div>
      <div class="prop"><label>Behavior</label><select id="obeh"><option value="wander">wander</option><option value="seek">seek nutrients</option><option value="avoid">avoid nutrients</option></select></div>
      <div class="prop"><label>Speed</label><input id="ospeed" type="range" min="0.2" max="2" step="0.05" value="${org.speed||1}"><div class="muted">${(org.speed||1).toFixed(2)}x</div></div>
      <div class="prop"><label>Stamina</label><input id="ostm" type="range" min="0" max="1" step="0.01" value="${org.stamina??0.8}"><div class="muted">${(org.stamina??0.8).toFixed(2)}</div></div>
      <div class="prop"><label>Gender</label><select id="ogender"><option value="male">male</option><option value="female">female</option><option value="hermaphrodite">hermaphrodite</option></select></div>
      <div class="prop"><label>Auto-reproduce</label><input id="oautoRepro" type="checkbox" ${org.autoReproduce?'checked':''}><div class="muted">Pairs with compatible organisms when mature.</div></div>
      <div class="prop"><label>Age</label><div class="muted">${(org.ageTicks||0)} ticks • Nutrient intake ${(org.nutrientIn||0).toFixed(2)} • Mate CD ${(org.mateCooldown||0)}</div></div>
      <div class="prop"><div class="row"><button id="omate" class="secondary">Mate Nearby</button></div></div>
    </div>`);
    inspector.appendChild(oc);
    oc.querySelector('#oname').onchange = (e)=>{ org.name = e.target.value; };
    oc.querySelector('#ocol').onchange = (e)=>{ org.color = e.target.value; };
    const ob = oc.querySelector('#obeh'); ob.value = org.behavior||'wander'; ob.onchange = ()=>{ org.behavior = ob.value==='seek'?'seek':(ob.value==='avoid'?'avoid':'wander'); };
    oc.querySelector('#ospeed').oninput = (e)=>{ const v=parseFloat(e.target.value)||1; org.speed=v; oc.querySelector('.muted').textContent=`${v.toFixed(2)}x`; };
    oc.querySelector('#ostm').oninput = (e)=>{ const v=parseFloat(e.target.value); org.stamina=Math.max(0,Math.min(1,v)); oc.querySelectorAll('.muted')[1].textContent=`${org.stamina.toFixed(2)}`; };
    const og = oc.querySelector('#ogender'); og.value = org.gender||'male'; og.onchange = ()=>{ org.gender = og.value; };
    oc.querySelector('#oautoRepro').onchange = (e)=>{ org.autoReproduce = !!e.target.checked; };
    oc.querySelector('#omate').onclick = ()=>{
      // find nearest compatible organism and attempt reproduction
      const self = ensureOrganismForGroup(o.groupId); if (!self) return;
      const c = centroidOfOrganism(self);
      let best=null, bestD2=1e12; let bestOrg=null;
      for (const [oid, other] of Object.entries(state.organisms||{})){
        if (other===self) continue;
        const ga=self.gender||'unknown', gb=other.gender||'unknown';
        const comp = (ga==='hermaphrodite' || gb==='hermaphrodite') || (ga==='male'&&gb==='female') || (ga==='female'&&gb==='male');
        if (!comp) continue; if (!organismHasRepro(self) || !organismHasRepro(other)) continue;
        if ((self.ageTicks||0) < 1000 || (other.ageTicks||0) < 1000) continue;
        if ((self.mateCooldown||0)>0 || (other.mateCooldown||0)>0) continue;
        const cc = centroidOfOrganism(other); const dx=cc.x-c.x, dy=cc.y-c.y; const d2=dx*dx+dy*dy;
        if (d2<bestD2){ bestD2=d2; bestOrg=other; best={dx,dy}; }
      }
      if (bestOrg){ reproduceOrganisms(self, bestOrg, o.groupId); }
    };
    const sys = html(`<div class="card" style="margin:.25rem 0;padding:.5rem;">
      <div class="prop"><label>System</label><div class="chip">${g.name} <span class="badge" style="margin-left:.4rem;border-color:${g.color};color:${g.color}">${o.groupId}</span></div></div>
      <div class="prop"><label>Name</label><input id="gname" value="${g.name}"></div>
      <div class="prop"><label>Color</label><input id="gcol" type="color" value="${/^#([0-9a-f]{6})$/i.test(g.color||'#6ea8fe')?(g.color||'#6ea8fe'):'#6ea8fe'}"></div>
      <div class="prop"><label>Behavior</label><select id="gbeh"><option value="wander">wander</option><option value="seek">seek nutrients</option><option value="avoid">avoid nutrients</option></select></div>
      <div class="prop"><label>Speed</label><input id="gspeed" type="range" min="0.2" max="2" step="0.05" value="${g.speed||1}"><div class="muted">${(g.speed||1).toFixed(2)}x</div></div>
      <div class="prop"><label>Stamina</label><input id="gstm" type="range" min="0" max="1" step="0.01" value="${g.stamina??0.8}"><div class="muted">${(g.stamina??0.8).toFixed(2)}</div></div>
      <div class="prop"><label>Auto-duplicate</label><input id="gauto" type="checkbox" ${g.autoDuplicate?'checked':''}></div>
  <div class="prop"><label>Age</label><div class="muted">${(g.ageTicks||0)} ticks • Nutrient intake ${(g.nutrientIn||0).toFixed(2)}</div></div>
  <div class="prop"><div class="row"><button id="gdup">Duplicate System</button></div></div>
    </div>`);
    inspector.appendChild(sys);
    sys.querySelector('#gname').onchange = (e)=>{ g.name = e.target.value; };
    sys.querySelector('#gcol').onchange = (e)=>{ g.color = e.target.value; };
    const gb = sys.querySelector('#gbeh'); gb.value = g.behavior||'wander'; gb.onchange = ()=>{ g.behavior = gb.value==='seek'?'seek':(gb.value==='avoid'?'avoid':'wander'); };
    sys.querySelector('#gspeed').oninput = (e)=>{ const v=parseFloat(e.target.value)||1; g.speed=v; sys.querySelector('.muted').textContent=`${v.toFixed(2)}x`; };
    sys.querySelector('#gstm').oninput = (e)=>{ const v=parseFloat(e.target.value); g.stamina=Math.max(0,Math.min(1,v)); sys.querySelectorAll('.muted')[1].textContent=`${g.stamina.toFixed(2)}`; };
    sys.querySelector('#gauto').onchange = (e)=>{ g.autoDuplicate = !!e.target.checked; };
    sys.querySelector('#gdup').onclick = ()=> duplicateGroup(o.groupId);
  }
  inspector.appendChild(html(`<div class="prop"><label>Type</label><div class="chip">${t.name} <span class="badge" style="margin-left:.4rem;border-color:${t.color};color:${t.color}">${t.id}</span></div></div>`));
  if (t?.desc) inspector.appendChild(html(`<div class="muted">${t.desc}</div>`));
      // Name
      const nameEl = html(`<div class="prop"><label>Name</label><input id="oname" placeholder="Optional name" value="${o.name||''}"></div>`);
  nameEl.querySelector('#oname').oninput = (e)=>{ o.name = e.target.value; markDirty(); };
      inspector.appendChild(nameEl);
  // Thermal panel (new)
  if (!o.thermal) o.thermal = { temperature:25, target:25, heatCapacity:10 };
  const th = o.thermal;
  const thPanel = html(`<div class="prop"><label>Thermal</label>
    <div class="row" style="gap:6px;align-items:center;">
      <span class="muted">Temp</span><div class="chip" id="oth-temp">${th.temperature.toFixed(1)}°C</div>
      <span class="muted">Target</span><input id="oth-target" type="number" value="${th.target}" style="width:70px">
      <span class="muted">Cap</span><input id="oth-cap" type="number" value="${th.heatCapacity}" style="width:60px">
    </div>
    <div class="muted" style="margin-top:4px;font-size:11px;">Over 90°C slows; packets may denature beyond chemical thresholds.</div>
  </div>`);
  inspector.appendChild(thPanel);
  setTimeout(()=>{
    const tgt = thPanel.querySelector('#oth-target');
    const cap = thPanel.querySelector('#oth-cap');
    const lbl = thPanel.querySelector('#oth-temp');
    tgt.oninput = (e)=>{ th.target = parseFloat(e.target.value)||th.target; };
    cap.oninput = (e)=>{ th.heatCapacity = Math.max(0.1, parseFloat(e.target.value)||th.heatCapacity); };
    if (!thPanel.dataset.live){ thPanel.dataset.live='1'; setInterval(()=>{ lbl.textContent = `${th.temperature.toFixed(1)}°C`; }, 1000); }
  },0);
  inspector.appendChild(html(`<div class="prop"><label>Position</label><div class="row"><input id="px" type="number" value="${o.x}"><input id="py" type="number" value="${o.y}"></div></div>`));
  const lockEl = html(`<div class="prop"><label>Lock</label><input id="olock" type="checkbox" ${o.locked?'checked':''}></div>`);
  inspector.appendChild(lockEl);
  lockEl.querySelector('#olock').onchange = (e)=>{ o.locked = !!e.target.checked; };
  const mob = (o.mobile !== false);
  const mobEl = html(`<div class="prop"><label>Mobile</label><input id="omob" type="checkbox" ${mob?'checked':''}><div class="muted">If unchecked, this organ won't drift when movement is on.</div></div>`);
  inspector.appendChild(mobEl);
  mobEl.querySelector('#omob').onchange = (e)=>{ o.mobile = !!e.target.checked; };
      const px = inspector.querySelector('#px'); const py = inspector.querySelector('#py');
  px.onchange = () => { o.x = parseFloat(px.value)||o.x; markDirty(); };
  py.onchange = () => { o.y = parseFloat(py.value)||o.y; markDirty(); };
  // Color override (useful for custom)
  const colorVal = (o.props?.color) || '';
  const colorEl = html(`<div class="prop"><label>Color</label><input id="ocolor" type="color" value="${/^#([0-9a-f]{6})$/i.test(colorVal)?colorVal:'#999999'}"><small class="muted">Leave as-is to use type color</small></div>`);
  inspector.appendChild(colorEl);
  colorEl.querySelector('#ocolor').onchange = (e)=>{ const v=e.target.value; o.props={...(o.props||{}), color:v}; markDirty(); };

  // Mixed Abilities (generic per-organ feature)
  {
    const mixer = (o.props.mixer ||= { parts: [] });
    const parts = Array.isArray(mixer.parts) ? mixer.parts : (mixer.parts = []);
    const wrap = html(`<div class="prop"><label>Mixed Abilities</label><div class="muted">Add extra abilities to run with this organ (top to bottom each tick).</div><div id="mx"></div></div>`);
    inspector.appendChild(wrap);
    const sec = wrap.querySelector('#mx');
    // Add controls
    const addWrap = document.createElement('div'); addWrap.className='row';
    const typeSel = document.createElement('select');
  ORGAN_TYPES.forEach(t=>{ if (!t.scenarioOnly && t.id !== 'repro'){ const opt=document.createElement('option'); opt.value=t.id; opt.textContent=t.name; typeSel.appendChild(opt); } });
    const addBtn = document.createElement('button'); addBtn.className='tool'; addBtn.textContent='Add Ability';
    addBtn.onclick = ()=>{ const id=typeSel.value; parts.push({ type:id, enabled:true, props: defaultPropsFor(id) }); markDirty(); updateInspector(); };
    addWrap.appendChild(typeSel); addWrap.appendChild(addBtn); sec.appendChild(addWrap);
    // Helpers: mini-editors per part type
    function renderPartEditor(container, part){
      const t = part.type;
      const p = (part.props ||= defaultPropsFor(t));
      // Clear container
      container.innerHTML = '';
      const addMuted = (text)=>{ const d=document.createElement('div'); d.className='muted'; d.textContent=text; container.appendChild(d); };
      const addRow = ()=>{ const r=document.createElement('div'); r.className='row'; container.appendChild(r); return r; };

      if (t==='pump'){
        const rate = p.rate ?? 0.05; const chemId = p.chemId||''; const autoRefill = p.autoRefill!==false; const refillRate = p.refillRate ?? 0.05;
        let r1 = addRow(); const inChem=document.createElement('input'); inChem.placeholder='Chem ID'; inChem.value=chemId; r1.appendChild(inChem);
        let r2 = addRow(); const rateEl=document.createElement('input'); rateEl.type='range'; rateEl.min='0'; rateEl.max='0.2'; rateEl.step='0.005'; rateEl.value=String(rate); r2.appendChild(rateEl);
        addMuted(`Rate: ${rate.toFixed(3)} per tick`);
        let r3 = addRow(); const cb=document.createElement('input'); cb.type='checkbox'; cb.checked=autoRefill; const lbl=document.createElement('label'); lbl.className='muted'; lbl.textContent='Auto-refill'; lbl.prepend(cb); r3.appendChild(lbl);
        let r4 = addRow(); const rr=document.createElement('input'); rr.type='range'; rr.min='0'; rr.max='0.2'; rr.step='0.005'; rr.value=String(refillRate); r4.appendChild(rr);
        inChem.onchange=()=>{ part.props={...p, chemId: inChem.value.trim()||''}; markDirty(); };
        rateEl.oninput=()=>{ const v=parseFloat(rateEl.value)||0; part.props={...p, rate:v}; container.querySelector('.muted').textContent=`Rate: ${v.toFixed(3)} per tick`; markDirty(); };
        cb.onchange=()=>{ part.props={...p, autoRefill: !!cb.checked}; markDirty(); };
        rr.oninput=()=>{ const v=parseFloat(rr.value)||0; part.props={...p, refillRate:v}; markDirty(); };
        return;
      }

      if (t==='reactor'){
        const r = p.recipe || { from:'A', to:'B', rate:0.3 };
        let r1 = addRow(); const from=document.createElement('input'); from.value=r.from; const to=document.createElement('input'); to.value=r.to; r1.appendChild(from); r1.appendChild(to);
        let r2 = addRow(); const rateEl=document.createElement('input'); rateEl.type='range'; rateEl.min='0'; rateEl.max='1'; rateEl.step='0.05'; rateEl.value=String(r.rate);
        const m=document.createElement('div'); m.className='muted'; m.textContent=String(r.rate.toFixed(2)); container.appendChild(rateEl); container.appendChild(m);
        from.onchange=()=>{ part.props={...p, recipe:{ ...(p.recipe||{}), from: from.value } }; markDirty(); };
        to.onchange=()=>{ part.props={...p, recipe:{ ...(p.recipe||{}), to: to.value } }; markDirty(); };
        rateEl.oninput=()=>{ const v=parseFloat(rateEl.value)||0; part.props={...p, recipe:{ ...(p.recipe||{}), rate:v } }; m.textContent=v.toFixed(2); markDirty(); };
        return;
      }

      if (t==='filter'){
        const att = p.attenuation || { toxin:0.4, nutrient:1.0, signal:1.0, structural:0.9 };
        const mk = (key, min=0, max=1, step=0.05)=>{ const r=addRow(); const lab=document.createElement('span'); lab.className='muted'; lab.textContent=key; r.appendChild(lab); const inp=document.createElement('input'); inp.type='range'; inp.min=String(min); inp.max=String(max); inp.step=String(step); inp.value=String(att[key] ?? 1); r.appendChild(inp); const mv=document.createElement('div'); mv.className='muted'; mv.textContent=String((att[key]??1).toFixed(2)); r.appendChild(mv); inp.oninput=()=>{ const v=parseFloat(inp.value)||0; const na={ ...(p.attenuation||{}), [key]:v }; part.props={...p, attenuation:na}; mv.textContent=v.toFixed(2); markDirty(); }; };
        mk('toxin'); mk('nutrient'); mk('signal'); mk('structural');
        return;
      }

      if (t==='booster'){
        const v = p.pressure ?? 0.6; const r=addRow(); const lab=document.createElement('span'); lab.className='muted'; lab.textContent='pressure'; r.appendChild(lab); const inp=document.createElement('input'); inp.type='range'; inp.min='0'; inp.max='2'; inp.step='0.05'; inp.value=String(v); r.appendChild(inp); const mv=document.createElement('div'); mv.className='muted'; mv.textContent=String(v.toFixed(2)); r.appendChild(mv); inp.oninput=()=>{ const val=parseFloat(inp.value)||0; part.props={...p, pressure: val}; mv.textContent=val.toFixed(2); markDirty(); };
        return;
      }

      if (t==='sink'){
        const v = p.absorb ?? 0.9; const r=addRow(); const lab=document.createElement('span'); lab.className='muted'; lab.textContent='absorb'; r.appendChild(lab); const inp=document.createElement('input'); inp.type='range'; inp.min='0'; inp.max='1'; inp.step='0.05'; inp.value=String(v); r.appendChild(inp); const mv=document.createElement('div'); mv.className='muted'; mv.textContent=String(v.toFixed(2)); r.appendChild(mv); inp.oninput=()=>{ const val=parseFloat(inp.value)||0; part.props={...p, absorb: val}; mv.textContent=val.toFixed(2); markDirty(); };
        return;
      }

      if (t==='excretor'){
        const v = p.excrete ?? 0.5; const r=addRow(); const lab=document.createElement('span'); lab.className='muted'; lab.textContent='excrete'; r.appendChild(lab); const inp=document.createElement('input'); inp.type='range'; inp.min='0'; inp.max='1'; inp.step='0.05'; inp.value=String(v); r.appendChild(inp); const mv=document.createElement('div'); mv.className='muted'; mv.textContent=String(v.toFixed(2)); r.appendChild(mv); inp.oninput=()=>{ const val=parseFloat(inp.value)||0; part.props={...p, excrete: val}; mv.textContent=val.toFixed(2); markDirty(); };
        return;
      }

      if (t==='special'){
        const mode = p.mode || 'speed'; const factor = Number.isFinite(p.factor)? p.factor:1.5; const duration = Math.max(0, Math.floor(p.duration ?? 180));
        let r1 = addRow(); const modeSel=document.createElement('select'); ['speed','strength','growth','stamina'].forEach(m=>{ const o=document.createElement('option'); o.value=m; o.textContent=m; if (m===mode) o.selected=true; modeSel.appendChild(o); }); r1.appendChild(modeSel);
        let r2 = addRow(); const fac=document.createElement('input'); fac.type='number'; fac.step='0.1'; fac.min='0'; fac.value=String(factor); r2.appendChild(fac);
        let r3 = addRow(); const dur=document.createElement('input'); dur.type='number'; dur.min='0'; dur.value=String(duration); r3.appendChild(dur);
        modeSel.onchange=()=>{ part.props={...p, mode: modeSel.value}; markDirty(); };
        fac.onchange=()=>{ const v=parseFloat(fac.value)||0; part.props={...p, factor:v}; markDirty(); };
        dur.onchange=()=>{ const v=Math.max(0, Math.floor(parseFloat(dur.value)||0)); part.props={...p, duration:v}; markDirty(); };
        addMuted('Targets and triggers can be configured on the base organ.');
        return;
      }

      if (t==='crusher'){
        const rate = p.rate ?? 0.5; const loss = p.loss ?? 0.05; const targets=(p.targets||[]).join(',');
        let r1 = addRow(); const lab1=document.createElement('span'); lab1.className='muted'; lab1.textContent='rate'; r1.appendChild(lab1); const s1=document.createElement('input'); s1.type='range'; s1.min='0'; s1.max='1'; s1.step='0.05'; s1.value=String(rate); r1.appendChild(s1); const mv1=document.createElement('div'); mv1.className='muted'; mv1.textContent=String(rate.toFixed(2)); r1.appendChild(mv1);
        let r2 = addRow(); const lab2=document.createElement('span'); lab2.className='muted'; lab2.textContent='loss'; r2.appendChild(lab2); const s2=document.createElement('input'); s2.type='range'; s2.min='0'; s2.max='0.5'; s2.step='0.01'; s2.value=String(loss); r2.appendChild(s2); const mv2=document.createElement('div'); mv2.className='muted'; mv2.textContent=`${(loss*100).toFixed(1)}%`; r2.appendChild(mv2);
        let r3 = addRow(); const tgs=document.createElement('input'); tgs.placeholder='Targets chem IDs (A,B,...)'; tgs.value=targets; r3.appendChild(tgs);
        s1.oninput=()=>{ const v=parseFloat(s1.value)||0; part.props={...p, rate:v}; mv1.textContent=v.toFixed(2); markDirty(); };
        s2.oninput=()=>{ const v=parseFloat(s2.value)||0; part.props={...p, loss:v}; mv2.textContent=`${(v*100).toFixed(1)}%`; markDirty(); };
        tgs.onchange=()=>{ const vals=(tgs.value||'').split(',').map(s=>s.trim()).filter(Boolean); part.props={...p, targets: vals}; markDirty(); };
        addMuted('Removes a small fraction as waste/heat; no conversion.');
        return;
      }

      // Fallback: display simple note
      addMuted('No editor for this ability type.');
    }

    // List parts with structured editors
    parts.forEach((p, idx)=>{
      const row = document.createElement('div'); row.className='card'; row.style.padding='6px'; row.style.marginTop='6px';
      const head = document.createElement('div'); head.className='row';
      const enabled = document.createElement('input'); enabled.type='checkbox'; enabled.checked = p.enabled !== false; enabled.onchange=()=>{ p.enabled=enabled.checked; markDirty(); };
  const type = document.createElement('select'); ORGAN_TYPES.forEach(t=>{ if (!t.scenarioOnly && t.id !== 'repro'){ const opt=document.createElement('option'); opt.value=t.id; opt.textContent=t.name; if (t.id===p.type) opt.selected=true; type.appendChild(opt); } });
      type.onchange=()=>{ p.type=type.value; p.props=defaultPropsFor(p.type); markDirty(); updateInspector(); };
      const up=document.createElement('button'); up.className='secondary'; up.textContent='↑'; up.onclick=()=>{ if (idx>0){ const t=parts[idx-1]; parts[idx-1]=parts[idx]; parts[idx]=t; markDirty(); updateInspector(); } };
      const down=document.createElement('button'); down.className='secondary'; down.textContent='↓'; down.onclick=()=>{ if (idx<parts.length-1){ const t=parts[idx+1]; parts[idx+1]=parts[idx]; parts[idx]=t; markDirty(); updateInspector(); } };
      const del=document.createElement('button'); del.className='secondary'; del.textContent='✕'; del.onclick=()=>{ parts.splice(idx,1); markDirty(); updateInspector(); };
  // Add a small color chip for the selected type for quick visual identification
  const chip = document.createElement('span'); chip.style.display='inline-block'; chip.style.width='12px'; chip.style.height='12px'; chip.style.borderRadius='50%'; chip.style.marginLeft='6px'; chip.style.border='1px solid #0001';
  const setChip = ()=>{ const tdef = ORGAN_TYPES.find(x=>x.id===p.type); chip.style.backgroundColor = tdef?.color || '#ccc'; };
  setChip();
  type.onchange = ()=>{ p.type=type.value; p.props=defaultPropsFor(p.type); setChip(); markDirty(); updateInspector(); };
  head.appendChild(enabled); head.appendChild(type); head.appendChild(chip); head.appendChild(up); head.appendChild(down); head.appendChild(del);
      row.appendChild(head);
  const body = document.createElement('div'); body.style.marginTop='6px'; row.appendChild(body);
  // Add a muted one-line description of the selected ability type
  const tdef = ORGAN_TYPES.find(x=>x.id===p.type); if (tdef?.desc){ const d=document.createElement('div'); d.className='muted'; d.textContent = tdef.desc; d.style.marginBottom='4px'; body.appendChild(d); }
      renderPartEditor(body, p);
      sec.appendChild(row);
    });
  }
  // Advanced per-type settings
      if (o.type==='booster'){
        const v = o.props?.pressure ?? 0.6;
        const el = html(`<div class="prop"><label>Booster Pressure</label><input id="pr" type="range" min="0" max="2" step="0.05" value="${v}"><div class="muted">${v.toFixed(2)}</div></div>`);
        inspector.appendChild(el);
        el.querySelector('#pr').oninput = (e)=>{ const val=parseFloat(e.target.value); o.props={...(o.props||{}), pressure:val}; el.querySelector('.muted').textContent=val.toFixed(2); markDirty(); };
      }
      if (o.type==='pump'){
        const rate = o.props?.rate ?? 0.05;
        const chemId = o.props?.chemId || '';
        const fuel = o.props?.fuel ?? 0;
        const capacity = o.props?.capacity ?? 1.0;
        const autoRefill = o.props?.autoRefill !== false;
        const refillRate = o.props?.refillRate ?? 0.05;
  const triggerTag = o.props?.triggerTag ?? 'signal';
  const allTags = Array.from(new Set((state.chemicals||[]).flatMap(c=>c.tags||[])));
  if (!allTags.includes('signal')) allTags.push('signal');
  const optsHtml = [''].concat(allTags).map(t=>`<option value="${t}">${t||'none'}</option>`).join('');
        const triggerBoost = o.props?.triggerBoost ?? 2.0;
        const el = html(`<div class="prop"><label>Pump</label>
          <div class="row"><input id="pchem" placeholder="Chem ID" value="${chemId}" style="width:80px"><button id="pclear" class="secondary">Clear</button></div>
          <div class="row"><input id="prate" type="range" min="0" max="0.2" step="0.005" value="${rate}"></div>
          <div class="muted">Rate: ${rate.toFixed(3)} per tick</div>
          <div class="row" style="margin-top:6px;align-items:center;gap:8px;">
            <span class="muted">Fuel</span>
            <progress max="${capacity}" value="${fuel}" style="width:120px"></progress>
            <span class="muted">${fuel.toFixed(2)} / ${capacity.toFixed(2)}</span>
          </div>
          <div class="row"><label class="muted"><input id="prefill" type="checkbox" ${autoRefill?'checked':''}> Auto-refill</label>
            <input id="prefillrate" type="range" min="0" max="0.2" step="0.005" value="${refillRate}" style="flex:1 0 120px"></div>
          <div class="row"><select id="ptriggerTag" style="width:140px">${optsHtml}</select>
            <input id="ptriggerBoost" type="number" min="1" step="0.1" value="${triggerBoost}" style="width:80px"></div>
        </div>`);
        inspector.appendChild(el);
        el.querySelector('#pchem').onchange = (e)=>{ o.props = { ...(o.props||{}), chemId: (e.target.value||'') || null }; markDirty(); };
        el.querySelector('#pclear').onclick = ()=>{ o.props = { ...(o.props||{}), chemId: null, fuel: 0 }; markDirty(); updateInspector(); };
        el.querySelector('#prate').oninput = (e)=>{ const v=parseFloat(e.target.value)||0; o.props={...(o.props||{}), rate:v}; el.querySelector('.muted').textContent = `Rate: ${v.toFixed(3)} per tick`; markDirty(); };
        el.querySelector('#prefill').onchange = (e)=>{ o.props = { ...(o.props||{}), autoRefill: !!e.target.checked }; markDirty(); };
        el.querySelector('#prefillrate').oninput = (e)=>{ const v=parseFloat(e.target.value)||0; o.props = { ...(o.props||{}), refillRate: v }; markDirty(); };
        const sel = el.querySelector('#ptriggerTag'); sel.value = triggerTag || '';
        sel.onchange = (e)=>{ const v=(e.target.value||'').trim(); o.props = { ...(o.props||{}), triggerTag: v || null }; markDirty(); };
        el.querySelector('#ptriggerBoost').onchange = (e)=>{ const v=Math.max(1, parseFloat(e.target.value)||1); o.props = { ...(o.props||{}), triggerBoost: v }; markDirty(); };
      }
      if (o.type==='filter'){
        const att = o.props?.attenuation || { toxin:0.4, nutrient:1.0, signal:1.0, structural:0.9 };
        const el = html(`<div class="prop"><label>Filter Attenuation</label>
          <div class="row"><span class="muted">toxin</span><input id="tox" type="range" min="0" max="1" step="0.05" value="${att.toxin}"></div>
          <div class="row"><span class="muted">nutrient</span><input id="nut" type="range" min="0" max="1" step="0.05" value="${att.nutrient}"></div>
          <div class="row"><span class="muted">signal</span><input id="sig" type="range" min="0" max="1" step="0.05" value="${att.signal}"></div>
          <div class="row"><span class="muted">structural</span><input id="str" type="range" min="0" max="1" step="0.05" value="${att.structural}"></div>
        </div>`);
        inspector.appendChild(el);
  el.querySelector('#tox').oninput = (e)=>{ const v = parseFloat(e.target.value); o.props = { ...(o.props||{}), attenuation: { ...(o.props?.attenuation||{}), toxin: v } }; markDirty(); };
  el.querySelector('#nut').oninput = (e)=>{ const v = parseFloat(e.target.value); o.props = { ...(o.props||{}), attenuation: { ...(o.props?.attenuation||{}), nutrient: v } }; markDirty(); };
  el.querySelector('#sig').oninput = (e)=>{ const v = parseFloat(e.target.value); o.props = { ...(o.props||{}), attenuation: { ...(o.props?.attenuation||{}), signal: v } }; markDirty(); };
  el.querySelector('#str').oninput = (e)=>{ const v = parseFloat(e.target.value); o.props = { ...(o.props||{}), attenuation: { ...(o.props?.attenuation||{}), structural: v } }; markDirty(); };
  const dir = html(`<div class="prop"><label>Apply Where</label><div class="row"><label><input id="fin" type="checkbox" ${o.props?.applyIn!==false?'checked':''}/> incoming</label><label><input id="fout" type="checkbox" ${o.props?.applyOut!==false?'checked':''}/> outgoing</label></div></div>`);
  inspector.appendChild(dir);
  dir.querySelector('#fin').onchange = (e)=>{ o.props = { ...(o.props||{}), applyIn: !!e.target.checked }; markDirty(); };
  dir.querySelector('#fout').onchange = (e)=>{ o.props = { ...(o.props||{}), applyOut: !!e.target.checked }; markDirty(); };
  const allowChemIds = (o.props?.allowChemIds||[]).join(',');
  const blockChemIds = (o.props?.blockChemIds||[]).join(',');
  const el2 = html(`<div class="prop"><label>Rules</label><input id="f-allow" placeholder="Allow Chem IDs (A,B,...)" value="${allowChemIds}"><input id="f-block" placeholder="Block Chem IDs (A,B,...)" value="${blockChemIds}"></div>`);
  inspector.appendChild(el2);
  el2.querySelector('#f-allow').onchange = (e)=>{ const vals=e.target.value.split(',').map(s=>s.trim()).filter(Boolean); o.props={...(o.props||{}), allowChemIds: vals}; markDirty(); };
  el2.querySelector('#f-block').onchange = (e)=>{ const vals=e.target.value.split(',').map(s=>s.trim()).filter(Boolean); o.props={...(o.props||{}), blockChemIds: vals}; markDirty(); };

        // Per-chemical conversion map editor
        const convWrap = html(`<div class="prop"><label>Conversions</label><div id="conv-rows"></div><button id="add-conv" class="tool">Add Mapping</button><div class="muted">Define A → B to convert chemical A into B on filter.</div></div>`);
        inspector.appendChild(convWrap);
        const rows = convWrap.querySelector('#conv-rows');
        function renderConv(){
          rows.innerHTML = '';
          const map = o.props?.convertMap || {};
          for (const [from,to] of Object.entries(map)){
            const row = html(`<div class="row" style="align-items:center;gap:.25rem;margin:.15rem 0;">
              <input class="from" placeholder="from" value="${from}" style="width:80px">
              <span>→</span>
              <input class="to" placeholder="to" value="${to}" style="width:80px">
              <button class="secondary del" title="Delete">x</button>
            </div>`);
            rows.appendChild(row);
            row.querySelector('.from').onchange = (e)=>{
              const nf = (e.target.value||'').trim();
              const curTo = (o.props.convertMap||{})[from];
              if (!o.props.convertMap) o.props.convertMap = {};
              delete o.props.convertMap[from];
              if (nf) o.props.convertMap[nf] = curTo;
              renderConv(); markDirty();
            };
            row.querySelector('.to').onchange = (e)=>{
              const nt = (e.target.value||'').trim();
              if (!o.props.convertMap) o.props.convertMap = {};
              o.props.convertMap[from] = nt;
              markDirty();
            };
            row.querySelector('.del').onclick = ()=>{ if (o.props.convertMap){ delete o.props.convertMap[from]; renderConv(); markDirty(); } };
          }
        }
        renderConv();
        convWrap.querySelector('#add-conv').onclick = ()=>{
          const a = state.chemicals[0]?.id || 'A';
          const b = state.chemicals[1]?.id || 'B';
          (o.props.convertMap ||= {});
          let key = a; let i = 0;
          while (o.props.convertMap[key] && i < 26){ key = a + (i+2); i++; }
          o.props.convertMap[key] = b;
          renderConv(); markDirty();
        };
      }
      if (o.type==='reactor'){
        const r = o.props.recipe || { from: 'A', to: 'B', rate: 0.3 };
        const el = html(`<div class="prop"><label>Recipe (from -> to, rate)</label><div class="row"><input id="from" value="${r.from}"><input id="to" value="${r.to}"></div><input id="rate" type="range" min="0" max="1" step="0.05" value="${r.rate}"><div class="muted">${r.rate.toFixed(2)}</div></div>`);
        inspector.appendChild(el);
  el.querySelector('#from').onchange = (e)=>{ o.props.recipe = { ...(o.props.recipe||{}), from:e.target.value, to:(o.props.recipe?.to||r.to), rate:(o.props.recipe?.rate??r.rate) }; markDirty(); };
  el.querySelector('#to').onchange = (e)=>{ o.props.recipe = { ...(o.props.recipe||{}), from:(o.props.recipe?.from||r.from), to:e.target.value, rate:(o.props.recipe?.rate??r.rate) }; markDirty(); };
  el.querySelector('#rate').oninput = (e)=>{ const v=parseFloat(e.target.value); o.props.recipe = { ...(o.props.recipe||{}), from:(o.props.recipe?.from||r.from), to:(o.props.recipe?.to||r.to), rate:v }; el.querySelector('.muted').textContent = v.toFixed(2); markDirty(); };
      }
      if (o.type==='crusher'){
        const rate = o.props?.rate ?? 0.5;
        const loss = o.props?.loss ?? 0.05;
        const targets = (o.props?.targets||[]).join(',');
        const el = html(`<div class="prop"><label>Crusher</label>
          <div class="row"><span class="muted">rate</span><input id="cr-rate" type="range" min="0" max="1" step="0.05" value="${rate}"><div class="muted">${rate.toFixed(2)}</div></div>
          <div class="row"><span class="muted">loss</span><input id="cr-loss" type="range" min="0" max="0.5" step="0.01" value="${loss}"><div class="muted">${(loss*100).toFixed(1)}%</div></div>
          <div class="row"><input id="cr-targets" placeholder="Targets chem IDs (A,B,...)" value="${targets}"></div>
          <div class="muted">Crusher removes a small fraction of processed material as waste/heat without changing chemical identity.</div>
        </div>`);
        inspector.appendChild(el);
        el.querySelector('#cr-rate').oninput = (e)=>{ const v=parseFloat(e.target.value)||0; o.props={...(o.props||{}), rate:v}; el.querySelectorAll('.muted')[0].textContent=v.toFixed(2); markDirty(); };
        el.querySelector('#cr-loss').oninput = (e)=>{ const v=parseFloat(e.target.value)||0; o.props={...(o.props||{}), loss:v}; el.querySelectorAll('.muted')[1].textContent=`${(v*100).toFixed(1)}%`; markDirty(); };
        el.querySelector('#cr-targets').onchange = (e)=>{ const vals=(e.target.value||'').split(',').map(s=>s.trim()).filter(Boolean); o.props={...(o.props||{}), targets: vals}; markDirty(); };
      }
      if (o.type==='sink'){
        const v = o.props?.absorb ?? 0.9;
        const el = html(`<div class="prop"><label>Absorption (fraction absorbed)</label><input id="ab" type="range" min="0" max="1" step="0.05" value="${v}"><div class="muted">${v.toFixed(2)}</div></div>`);
        inspector.appendChild(el);
  el.querySelector('#ab').oninput = (e)=>{ const val=parseFloat(e.target.value); o.props={...(o.props||{}), absorb:val}; el.querySelector('.muted').textContent=val.toFixed(2); markDirty(); };
      }
      if (o.type==='excretor'){
        const v = o.props?.excrete ?? 0.5;
        const el = html(`<div class="prop"><label>Excretion (fraction released)</label><input id="ex" type="range" min="0" max="1" step="0.05" value="${v}"><div class="muted">${v.toFixed(2)}</div></div>`);
        inspector.appendChild(el);
  el.querySelector('#ex').oninput = (e)=>{ const val=parseFloat(e.target.value); o.props={...(o.props||{}), excrete:val}; el.querySelector('.muted').textContent=val.toFixed(2); markDirty(); };
      }
      if (o.type==='special'){
        const p = o.props || {};
        const mode = p.mode || 'speed';
        const factor = Number.isFinite(p.factor) ? p.factor : 1.5;
        const on = !!p.on;
        const duration = Math.max(0, Math.floor(p.duration ?? 180));
        const triggerTag = p.triggerTag || '';
        const targets = p.targets || { groups: [], organs: [], chems: [] };
        const el = html(`<div class="prop"><label>Special Buff</label>
          <div class="row"><span class="muted">mode</span>
            <select id="sp-mode"><option value="speed">speed</option><option value="strength">strength</option><option value="growth">growth</option><option value="stamina">stamina</option></select>
            <span class="muted">factor</span><input id="sp-factor" type="number" step="0.1" min="0" value="${factor}" style="width:80px">
          </div>
          <div class="row"><label><input id="sp-on" type="checkbox" ${on?'checked':''}/> activated</label>
            <span class="muted">trigger tag</span><input id="sp-trig" placeholder="optional tag" value="${triggerTag}" style="width:120px">
            <span class="muted">duration</span><input id="sp-dur" type="number" min="0" step="1" value="${duration}" style="width:80px">
          </div>
          <div class="row"><span class="muted">chem IDs</span><input id="sp-chems" placeholder="A,B,..." value="${(targets.chems||[]).join(',')}"></div>
          <div class="row"><span class="muted">organ IDs</span><input id="sp-orgs" placeholder="id1,id2,..." value="${(targets.organs||[]).join(',')}"></div>
          <div class="row"><span class="muted">system IDs</span><input id="sp-groups" placeholder="gid1,gid2,..." value="${(targets.groups||[]).join(',')}"></div>
          <div class="muted">Speed: faster chemicals/organs/systems. Strength: higher organ rates/output. Growth: systems/selected organs mature/enlarge. Stamina: faster stamina regeneration for selected systems.</div>
        </div>`);
        inspector.appendChild(el);
        const m = el.querySelector('#sp-mode'); m.value = mode; m.onchange = ()=>{ o.props={...(o.props||{}), mode:m.value}; markDirty(); };
        el.querySelector('#sp-factor').onchange = (e)=>{ const v=Math.max(0, parseFloat(e.target.value)||0); o.props={...(o.props||{}), factor:v}; markDirty(); };
        el.querySelector('#sp-on').onchange = (e)=>{ o.props={...(o.props||{}), on: !!e.target.checked}; markDirty(); };
        el.querySelector('#sp-trig').onchange = (e)=>{ o.props={...(o.props||{}), triggerTag: (e.target.value||'').trim()}; markDirty(); };
        el.querySelector('#sp-dur').onchange = (e)=>{ const v=Math.max(0, Math.floor(parseFloat(e.target.value)||0)); o.props={...(o.props||{}), duration:v}; markDirty(); };
        el.querySelector('#sp-chems').onchange = (e)=>{ const vals=e.target.value.split(',').map(s=>s.trim()).filter(Boolean); o.props={...(o.props||{}), targets:{ ...(o.props?.targets||{}), chems: vals }}; markDirty(); };
        el.querySelector('#sp-orgs').onchange = (e)=>{ const vals=e.target.value.split(',').map(s=>s.trim()).filter(Boolean); o.props={...(o.props||{}), targets:{ ...(o.props?.targets||{}), organs: vals }}; markDirty(); };
        el.querySelector('#sp-groups').onchange = (e)=>{ const vals=e.target.value.split(',').map(s=>s.trim()).filter(Boolean); o.props={...(o.props||{}), targets:{ ...(o.props?.targets||{}), groups: vals }}; markDirty(); };
      }
      // (Legacy Hybrid panel removed in favor of generic Mixed Abilities)
      if (o.type==='isolator'){
        const tag = o.props?.allowTag ?? 'nutrient';
        const el = html(`<div class="prop"><label>Allow Tag (for internal transfer)</label><input id="al" value="${tag}"></div>`);
        inspector.appendChild(el);
  el.querySelector('#al').onchange = (e)=>{ o.props={...(o.props||{}), allowTag:e.target.value}; markDirty(); };
  const allowIds = (o.props?.allowChemIds||[]).join(',');
  const elIds = html(`<div class="prop"><label>Allow Chem IDs</label><input id="iallow" placeholder="A,B,..." value="${allowIds}"></div>`);
  inspector.appendChild(elIds);
  elIds.querySelector('#iallow').onchange = (e)=>{ const vals=e.target.value.split(',').map(s=>s.trim()).filter(Boolean); o.props={...(o.props||{}), allowChemIds: vals}; markDirty(); };
        const openBtn = html(`<button class="tool">Open Inside</button>`);
        openBtn.onclick = () => enterOrgan(o);
        inspector.appendChild(openBtn);
      } else {
        const openBtn = html(`<button class="tool">Open Inside</button>`);
        openBtn.onclick = () => enterOrgan(o);
        inspector.appendChild(openBtn);
      }
        if (o.type==='repro'){
          inspector.appendChild(html(`<div class="muted">System seed: enables mating/duplication and emits developmental signals. This is a system-level module and is hidden from the placement palette.</div>`));
        }
      if (o.type==='custom'){
        const wrap = html(`<div class="prop"><label>Rules</label><div id="rules"></div><button id="add-rule" class="tool">Add Rule</button></div>`);
        inspector.appendChild(wrap);
        const rulesDiv = wrap.querySelector('#rules');
        function renderRules(){
          rulesDiv.innerHTML = '';
          const rules = Array.isArray(o.props?.rules)? o.props.rules : (o.props.rules = []);
          rules.forEach((r, idx) => {
            const row = html(`<div class="card" style="margin:.25rem 0;padding:.5rem;">
              <div class="row"><label style="width:80px">Type</label>
                <select id="rtype">
                  <option value="scale">scale</option>
                  <option value="absorb">absorb</option>
                  <option value="convert">convert</option>
                  <option value="emit">emit</option>
                  <option value="pressure">pressure</option>
                </select>
              </div>
              <div class="row"><input id="rchem" placeholder="chemId (optional)" value="${r.chemId||''}"><input id="rtag" placeholder="tag (optional)" value="${r.tag||''}"></div>
              <div class="row" id="params"></div>
              <div class="row"><button id="del" class="secondary">Delete</button></div>
            </div>`);
            rulesDiv.appendChild(row);
            const typeSel = row.querySelector('#rtype'); typeSel.value = r.type || 'scale';
            const chemInp = row.querySelector('#rchem'); const tagInp = row.querySelector('#rtag');
            const params = row.querySelector('#params');
            function syncParams(){
              params.innerHTML = '';
              const t = typeSel.value;
              if (t==='scale'){
                const f = r.factor ?? 1;
                params.appendChild(html(`<span class="muted">factor</span>`));
                const input = html(`<input id="pf" type="range" min="0" max="2" step="0.05" value="${f}">`);
                params.appendChild(input);
                const lab = html(`<div class="muted">${f.toFixed(2)}</div>`); params.appendChild(lab);
                input.oninput=(e)=>{ r.factor=parseFloat(e.target.value); lab.textContent=r.factor.toFixed(2); };
              } else if (t==='absorb'){
                const rate = r.rate ?? 0.5;
                params.appendChild(html(`<span class="muted">rate</span>`));
                const input = html(`<input id="pr" type="range" min="0" max="1" step="0.05" value="${rate}">`);
                params.appendChild(input);
                const lab = html(`<div class="muted">${rate.toFixed(2)}</div>`); params.appendChild(lab);
                input.oninput=(e)=>{ r.rate=parseFloat(e.target.value); lab.textContent=r.rate.toFixed(2); };
              } else if (t==='convert'){
                const to = r.toChemId || 'B'; const rate=r.rate ?? 0.3;
                params.appendChild(html(`<input id="pto" placeholder="to chemId" value="${to}">`));
                const input = html(`<input id="pr" type="range" min="0" max="1" step="0.05" value="${rate}">`);
                params.appendChild(input);
                const lab = html(`<div class="muted">rate ${rate.toFixed(2)}</div>`); params.appendChild(lab);
                params.querySelector('#pto').onchange=(e)=>{ r.toChemId = e.target.value; };
                input.oninput=(e)=>{ r.rate=parseFloat(e.target.value); lab.textContent=`rate ${r.rate.toFixed(2)}`; };
              } else if (t==='emit'){
                const chem = r.chemId || 'A'; const amt = r.amount ?? 0.2;
                params.appendChild(html(`<input id="pc" placeholder="chemId" value="${chem}">`));
                const input = html(`<input id="pa" type="range" min="0" max="1" step="0.05" value="${amt}">`);
                params.appendChild(input);
                const lab = html(`<div class="muted">amt ${amt.toFixed(2)}</div>`); params.appendChild(lab);
                params.querySelector('#pc').onchange=(e)=>{ r.chemId = e.target.value; };
                input.oninput=(e)=>{ r.amount=parseFloat(e.target.value); lab.textContent=`amt ${r.amount.toFixed(2)}`; };
              } else if (t==='pressure'){
                const amt = r.amount ?? 0.6;
                params.appendChild(html(`<span class="muted">amount</span>`));
                const input = html(`<input id="pp" type="range" min="0" max="2" step="0.05" value="${amt}">`);
                params.appendChild(input);
                const lab = html(`<div class="muted">${amt.toFixed(2)}</div>`); params.appendChild(lab);
                input.oninput=(e)=>{ r.amount=parseFloat(e.target.value); lab.textContent=r.amount.toFixed(2); };
              }
            }
            typeSel.onchange = ()=>{ r.type = typeSel.value; syncParams(); };
            chemInp.onchange = (e)=>{ r.chemId = e.target.value || null; };
            tagInp.onchange = (e)=>{ r.tag = e.target.value || null; };
            row.querySelector('#del').onclick = ()=>{ o.props.rules.splice(idx,1); renderRules(); };
            syncParams();
          });
        }
        renderRules();
        wrap.querySelector('#add-rule').onclick = ()=>{ (o.props.rules ||= []).push({ type:'scale', factor:1 }); renderRules(); };
      }
  inspector.appendChild(html(`<div class="muted">Delete/Backspace deletes selection. Erase (E) deletes on click.</div>`));
  } else if (sel.type==='organism'){
      const org = state.organisms?.[sel.id];
      if (!org){ inspector.innerHTML = '<p>Missing organism.</p>'; return; }
      inspector.appendChild(html(`<div class="prop"><label>Organism</label><div class="chip">${org.name} <span class="badge" style="margin-left:.4rem;border-color:${org.color};color:${org.color}">${sel.id}</span></div></div>`));
      // Basic controls (reuse organism-level controls)
      const oc = html(`<div class="card" style="margin:.25rem 0;padding:.5rem;">
        <div class="prop"><label>Name</label><input id="oname" value="${org.name}"></div>
        <div class="prop"><label>Color</label><input id="ocol" type="color" value="${/^#([0-9a-f]{6})$/i.test(org.color||'#6ea8fe')?(org.color||'#6ea8fe'):'#6ea8fe'}"></div>
        <div class="prop"><label>Behavior</label><select id="obeh"><option value="wander">wander</option><option value="seek">seek nutrients</option><option value="avoid">avoid nutrients</option></select></div>
        <div class="prop"><label>Speed</label><input id="ospeed" type="range" min="0.2" max="2" step="0.05" value="${org.speed||1}"><div class="muted">${(org.speed||1).toFixed(2)}x</div></div>
        <div class="prop"><label>Stamina</label><input id="ostm" type="range" min="0" max="1" step="0.01" value="${org.stamina??0.8}"><div class="muted">${(org.stamina??0.8).toFixed(2)}</div></div>
        <div class="prop"><label>Gender</label><select id="ogender"><option value="male">male</option><option value="female">female</option><option value="hermaphrodite">hermaphrodite</option></select></div>
        <div class="prop"><label>Auto-reproduce</label><input id="oautoRepro" type="checkbox" ${org.autoReproduce?'checked':''}></div>
        <div class="prop"><label>Age</label><div class="muted">${(org.ageTicks||0)} ticks • Nutrient intake ${(org.nutrientIn||0).toFixed(2)} • Mate CD ${(org.mateCooldown||0)}</div></div>
      </div>`);
      inspector.appendChild(oc);
      oc.querySelector('#oname').onchange = (e)=>{ org.name = e.target.value; };
      oc.querySelector('#ocol').onchange = (e)=>{ org.color = e.target.value; };
      const ob = oc.querySelector('#obeh'); ob.value = org.behavior||'wander'; ob.onchange = ()=>{ org.behavior = ob.value==='seek'?'seek':(ob.value==='avoid'?'avoid':'wander'); };
      oc.querySelector('#ospeed').oninput = (e)=>{ const v=parseFloat(e.target.value)||1; org.speed=v; oc.querySelector('.muted').textContent=`${v.toFixed(2)}x`; };
      oc.querySelector('#ostm').oninput = (e)=>{ const v=parseFloat(e.target.value); org.stamina=Math.max(0,Math.min(1,v)); oc.querySelectorAll('.muted')[1].textContent=`${org.stamina.toFixed(2)}`; };
      const og = oc.querySelector('#ogender'); og.value = org.gender||'male'; og.onchange = ()=>{ org.gender = og.value; };
      oc.querySelector('#oautoRepro').onchange = (e)=>{ org.autoReproduce = !!e.target.checked; };
  } else if (sel.type==='conn'){
      const c = state.connectors.find(x=>x.id===sel.id);
      if (!c){
        inspector.appendChild(html(`<div class="prop"><label>Connector</label><div class="muted">(missing)</div></div>`));
        return; // avoid referencing c below
      } else {
        const a = getOrganById(c?.srcId ?? c?.a), b = getOrganById(c?.dstId ?? c?.b);
        inspector.appendChild(html(`<div class="prop"><label>Endpoints</label><div>${a?.id||'(none)'} ↔ ${b?.id||'(none)'}</div></div>`));
      }
    // Connector type & props
  const typeEl = html(`<div class="prop"><label>Type</label><select id="it-type"><option value="canal">Canal</option><option value="flap">Flap</option><option value="flap-branch">Flap + Branch</option><option value="membrane">Membrane</option><option value="signal">Signal</option><option value="double-tube">Double-Tube</option><option value="link">Link</option></select></div>`);
      inspector.appendChild(typeEl);
      const itType = typeEl.querySelector('#it-type'); itType.value = c.type || 'canal';
  itType.onchange = () => { c.type = itType.value; updateInspector(); };
  // Enabled toggle & lock
  const en = !!(c.props?.enabled ?? true);
  const enEl = html(`<div class="prop"><label>Open</label><input id="it-en" type="checkbox" ${en?'checked':''}></div>`);
  inspector.appendChild(enEl);
      enEl.querySelector('#it-en').onchange = (e)=>{ c.props = { ...(c.props||{}), enabled: e.target.checked }; markDirty(); };
      const lockEl = html(`<div class="prop"><label>Lock</label><input id="it-lock" type="checkbox" ${c.locked?'checked':''}></div>`);
      inspector.appendChild(lockEl);
      lockEl.querySelector('#it-lock').onchange = (e)=>{ c.locked = !!e.target.checked; };
      if (c.type === 'flap' || c.type === 'valve' || c.type === 'flap-branch' || c.type === 'valve-branch'){
        const openness = c.props?.openness ?? 0.5;
        const blen = c.props?.branchLength ?? 18;
        const el = html(`<div class="prop"><label>Flap${(c.type==='flap-branch'||c.type==='valve-branch')?' + Branch':''}</label>
          <div class="row" style="align-items:center;gap:8px;"><span class="muted">openness</span><input id="it-open" type="range" min="0" max="1" step="0.05" value="${openness}"><div class="muted">${openness.toFixed(2)}</div></div>
          ${(c.type==='flap-branch'||c.type==='valve-branch')?`<div class="row" style="align-items:center;gap:8px;"><span class="muted">branch length</span><input id="it-blen" type="range" min="4" max="64" step="1" value="${blen}"><div class="muted">${blen.toFixed(0)} px</div></div>`:''}
        </div>`);
        inspector.appendChild(el);
        el.querySelector('#it-open').oninput = (e)=>{ const v=parseFloat(e.target.value); c.props={...(c.props||{}), openness:v}; el.querySelector('.muted').textContent=v.toFixed(2); markDirty(); };
        const blCtrl = el.querySelector('#it-blen');
        if (blCtrl){ blCtrl.oninput = (e)=>{ const v=Math.max(4, Math.min(64, parseFloat(e.target.value)||18)); c.props={...(c.props||{}), branchLength:v}; el.querySelectorAll('.muted')[3].textContent=`${v.toFixed(0)} px`; markDirty(); }; }
      }
      if (c.type === 'double-tube'){
        const speedMult = c.props?.speedMult ?? 1.4;
        const loss = c.props?.loss ?? 0.005;
        const el = html(`<div class="prop"><label>Double-Tube</label>
          <div class="row" style="align-items:center;gap:8px;">
            <span class="muted">speed</span><input id="dt-speed" type="range" min="1" max="3" step="0.05" value="${speedMult}"><div class="muted">${speedMult.toFixed(2)}x</div>
          </div>
          <div class="row" style="align-items:center;gap:8px;">
            <span class="muted">loss</span><input id="dt-loss" type="range" min="0" max="0.05" step="0.001" value="${loss}"><div class="muted">${(loss*100).toFixed(1)}%</div>
          </div>
        </div>`);
        inspector.appendChild(el);
        el.querySelector('#dt-speed').oninput = (e)=>{ const v=parseFloat(e.target.value)||1; c.props={...(c.props||{}), speedMult:v}; el.querySelectorAll('.muted')[1].textContent=`${v.toFixed(2)}x`; markDirty(); };
        el.querySelector('#dt-loss').oninput = (e)=>{ const v=parseFloat(e.target.value)||0; c.props={...(c.props||{}), loss:v}; el.querySelectorAll('.muted')[3].textContent=`${(v*100).toFixed(1)}%`; markDirty(); };
      }
      if (c.type === 'membrane'){
      const allowTag = c.props?.allowTag ?? 'nutrient';
      const allowIds = (c.props?.allowChemIds||[]).join(',');
      const permeability = c.props?.permeability ?? 0.6;
      const passiveOnly = !!c.props?.passiveOnly;
      const activeBoost = c.props?.activeBoost ?? 1.5;
      const activeLoss = c.props?.activeLoss ?? 0.03;
      const el = html(`<div class="prop"><label>Membrane Rules</label>
        <input id="it-tag" placeholder="Allow Tag" value="${allowTag}">
        <input id="it-ids" placeholder="Allow IDs (A,B,...)" value="${allowIds}">
        <div class="row" style="margin-top:6px;align-items:center;gap:8px;">
          <span class="muted">permeability</span><input id="it-perm" type="range" min="0" max="1" step="0.05" value="${permeability}"><div class="muted">${permeability.toFixed(2)}</div>
        </div>
        <div class="row" style="align-items:center;gap:8px;">
          <label class="muted"><input id="it-passive" type="checkbox" ${passiveOnly?'checked':''}/> passive only</label>
          <span class="muted">active boost</span><input id="it-aboost" type="range" min="1" max="3" step="0.05" value="${activeBoost}"><div class="muted">${activeBoost.toFixed(2)}x</div>
          <span class="muted">active loss</span><input id="it-aloss" type="range" min="0" max="0.2" step="0.005" value="${activeLoss}"><div class="muted">${(activeLoss*100).toFixed(1)}%</div>
        </div>
        <div class="muted">Passive transport is gated by permeability and penalizes toxins/structural. Active transport boosts allowed chem speed with a small loss (energy cost).</div>
      </div>`);
  inspector.appendChild(el);
  el.querySelector('#it-tag').onchange = (e)=>{ c.props={...(c.props||{}), allowTag:e.target.value}; markDirty(); };
  el.querySelector('#it-ids').onchange = (e)=>{ const vals=e.target.value.split(',').map(s=>s.trim()).filter(Boolean); c.props={...(c.props||{}), allowChemIds: vals}; markDirty(); };
      el.querySelector('#it-perm').oninput = (e)=>{ const v=parseFloat(e.target.value)||0; c.props={...(c.props||{}), permeability:v}; el.querySelectorAll('.muted')[1].textContent=v.toFixed(2); markDirty(); };
      el.querySelector('#it-passive').onchange = (e)=>{ c.props={...(c.props||{}), passiveOnly: !!e.target.checked}; markDirty(); };
      el.querySelector('#it-aboost').oninput = (e)=>{ const v=parseFloat(e.target.value)||1; c.props={...(c.props||{}), activeBoost:v}; el.querySelectorAll('.muted')[3].textContent=`${v.toFixed(2)}x`; markDirty(); };
      el.querySelector('#it-aloss').oninput = (e)=>{ const v=parseFloat(e.target.value)||0; c.props={...(c.props||{}), activeLoss:v}; el.querySelectorAll('.muted')[5].textContent=`${(v*100).toFixed(1)}%`; markDirty(); };
      }
      if (c.type === 'signal'){
        const boost = c.props?.boost ?? 1.5;
        const loss = c.props?.loss ?? 0.02;
        const el = html(`<div class="prop"><label>Signal Properties</label><div class="row"><span class="muted">boost</span><input id="sig-boost" type="range" min="1" max="3" step="0.05" value="${boost}"></div><div class="muted">${boost.toFixed(2)}x speed</div><div class="row"><span class="muted">loss</span><input id="sig-loss" type="range" min="0" max="0.1" step="0.005" value="${loss}"></div><div class="muted">${(loss*100).toFixed(1)}% per step</div></div>`);
        inspector.appendChild(el);
        el.querySelector('#sig-boost').oninput = (e)=>{ const v=parseFloat(e.target.value); c.props={...(c.props||{}), boost:v}; el.querySelectorAll('.muted')[1].textContent = `${v.toFixed(2)}x speed`; markDirty(); };
        el.querySelector('#sig-loss').oninput = (e)=>{ const v=parseFloat(e.target.value); c.props={...(c.props||{}), loss:v}; el.querySelectorAll('.muted')[3].textContent = `${(v*100).toFixed(1)}% per step`; markDirty(); };
      }
      inspector.appendChild(html(`<div class="prop"><label>Packets in transit</label><div>${c.flow.length}</div></div>`));
  inspector.appendChild(html(`<div class="muted">Connector speed and effects depend on attached organs (pump speeds up, filter slows toxins, reactor can convert).</div>`));
  inspector.appendChild(html(`<div class="muted">Delete/Backspace deletes selection. Erase (E) deletes on click.</div>`));
  } else if (sel.type==='wall'){
      const w = state.walls.find(x=>x.id===sel.id);
      inspector.appendChild(html(`<div class="prop"><label>Bubble Type</label><select id="wt"><option value="protect">Protect</option><option value="absorb">Absorb</option><option value="emit">Emit</option><option value="excrete">Excrete</option></select></div>`));
  const wt = inspector.querySelector('#wt'); wt.value = w.type || 'protect'; wt.onchange = () => { w.type = wt.value; updateInspector(); markDirty(); };
      if (w.type==='protect'){
        const perm = w.props?.permeability ?? 0.2;
        const el = html(`<div class="prop"><label>Permeability</label><input id="perm" type="range" min="0" max="1" step="0.05" value="${perm}"><div class="muted">${perm.toFixed(2)}</div></div>`);
        inspector.appendChild(el);
        el.querySelector('#perm').oninput = (e)=>{ const v=parseFloat(e.target.value); w.props={...(w.props||{}), permeability:v}; el.querySelector('.muted').textContent=v.toFixed(2); markDirty(); };
        const allowTag = w.props?.allowTag ?? '';
        const allowChem = (w.props?.allowChemIds || []).join(',');
        const el2 = html(`<div class="prop"><label>Allow</label><input id="wtag" placeholder="Allow Tag (optional)" value="${allowTag}"><input id="wchems" placeholder="Allow Chem IDs (A,B,...)" value="${allowChem}"></div>`);
        inspector.appendChild(el2);
        el2.querySelector('#wtag').onchange = (e)=>{ w.props={...(w.props||{}), allowTag:e.target.value||null}; markDirty(); };
        el2.querySelector('#wchems').onchange = (e)=>{ const vals=e.target.value.split(',').map(s=>s.trim()).filter(Boolean); w.props={...(w.props||{}), allowChemIds: vals}; markDirty(); };
      } else if (w.type==='absorb'){
        const tag = w.props?.targetTag ?? 'toxin';
        const el = html(`<div class="prop"><label>Target Tag</label><input id="wtg" value="${tag}"></div>`);
        inspector.appendChild(el);
        el.querySelector('#wtg').onchange = (e)=>{ w.props = { ...(w.props||{}), targetTag: e.target.value||'toxin' }; markDirty(); };
      } else if (w.type==='emit'){
        const chemId = w.props?.chemId || 'A'; const rate = w.props?.rate ?? 0.02;
        const el = html(`<div class="prop"><label>Emit</label><div class="row"><input id="wcid" value="${chemId}" placeholder="Chem ID"><input id="wrate" type="range" min="0" max="0.2" step="0.005" value="${rate}"></div><div class="muted">Rate: ${rate.toFixed(3)}</div></div>`);
        inspector.appendChild(el);
        el.querySelector('#wcid').onchange = (e)=>{ w.props = { ...(w.props||{}), chemId: e.target.value||'A' }; markDirty(); };
        el.querySelector('#wrate').oninput = (e)=>{ const v=parseFloat(e.target.value); w.props = { ...(w.props||{}), rate: v }; el.querySelector('.muted').textContent = `Rate: ${v.toFixed(3)}`; markDirty(); };
      } else if (w.type==='excrete'){
        inspector.appendChild(html(`<div class="muted">Nutrients flow slightly faster when exiting this bubble.</div>`));
      }
      const color = w.props?.color || '#445';
      const width = w.props?.width ?? 6;
      const el4 = html(`<div class="prop"><label>Style</label><div class="row"><input id="wcolor" type="color" value="${/^#([0-9a-f]{6})$/i.test(color)?color:'#444444'}"><input id="wwidth" type="range" min="2" max="16" step="1" value="${width}"></div><div class="muted">Width: ${width.toFixed(0)}</div></div>`);
      inspector.appendChild(el4);
      el4.querySelector('#wcolor').onchange = (e)=>{ w.props = { ...(w.props||{}), color: e.target.value }; markDirty(); };
      el4.querySelector('#wwidth').oninput = (e)=>{ const v=parseInt(e.target.value,10); w.props = { ...(w.props||{}), width: v }; el4.querySelector('.muted').textContent = `Width: ${v}`; markDirty(); };
  // Lock & delete wall action
  const lck = html(`<div class="prop"><label>Lock</label><input id="wlock" type="checkbox" ${w.locked?'checked':''}></div>`);
  inspector.appendChild(lck);
  lck.querySelector('#wlock').onchange = (e)=>{ w.locked = !!e.target.checked; };
  // Delete wall action
      const delBtn = html(`<div class="prop"><button id="wdel" class="danger">Delete Wall</button></div>`);
      inspector.appendChild(delBtn);
      delBtn.querySelector('#wdel').onclick = ()=>{
        state.walls = state.walls.filter(q=>q.id!==w.id);
        state.selection = null;
        updateInspector(); markDirty();
      };
  inspector.appendChild(html(`<div class="muted">Delete/Backspace deletes selection. Erase (E) deletes on click.</div>`));
    } else if (sel.type==='chem'){
      const c = state.chemicals.find(x=>x.id===sel.id);
      if (!c){ inspector.innerHTML = '<p>Missing chemical.</p>'; return; }
      inspector.appendChild(html(`<div class="prop"><label>Chemical</label><div class="chip">${c.name} <span class="badge" style="margin-left:.4rem;border-color:${c.color};color:${c.color}">${c.id}</span></div></div>`));
      // ID + name
      const base = html(`<div class="prop"><label>Identity</label><div class="row"><input id="cid" value="${c.id}"><input id="cname" value="${c.name}"></div></div>`);
      inspector.appendChild(base);
      base.querySelector('#cid').onchange = (e)=>{ const v=(e.target.value||'').trim(); if (v && v!==c.id) renameChemicalId(c.id, v); };
      base.querySelector('#cname').oninput = (e)=>{ c.name = e.target.value; renderPalettes(); };
      // Color
      const col = html(`<div class="prop"><label>Color</label><input id="ccolor" type="color" value="${/^#([0-9a-f]{6})$/i.test(c.color)?c.color:'#ffaa00'}"></div>`);
      inspector.appendChild(col);
      col.querySelector('#ccolor').onchange = (e)=>{ c.color = e.target.value; renderPalettes(); };
      // Formula + composition + molar mass
      const form = html(`<div class="prop"><label>Formula</label><div class="row"><input id="cform" placeholder="e.g., H2O, C6H12O6" value="${c.formula||''}"><span class="muted" id="mm">${c.molarMass?`${c.molarMass.toFixed(3)} g/mol`:''}</span></div><div class="muted" id="comp">${c.composition?Object.entries(c.composition).map(([k,v])=>`${k}${v>1?v:''}`).join(' • '):''}</div></div>`);
      inspector.appendChild(form);
      form.querySelector('#cform').onchange=(e)=>{ const f=(e.target.value||'').trim(); c.formula = f || undefined; c.composition = f? parseFormula(f) : undefined; c.molarMass = c.composition? computeMolarMass(c.composition) : undefined; const mm=form.querySelector('#mm'); const cp=form.querySelector('#comp'); mm.textContent = c.molarMass? `${c.molarMass.toFixed(3)} g/mol` : ''; cp.textContent = c.composition? Object.entries(c.composition).map(([k,v])=>`${k}${v>1?v:''}`).join(' • ') : ''; markDirty(); };
      // Physical properties
      const phys = html(`<div class="prop"><label>Physical</label>
        <div class="row" style="gap:6px;">
          <select id="cstate">
            <option value="">(state)</option>
            <option value="solid" ${c.state==='solid'?'selected':''}>solid</option>
            <option value="liquid" ${c.state==='liquid'?'selected':''}>liquid</option>
            <option value="gas" ${c.state==='gas'?'selected':''}>gas</option>
          </select>
          <input id="cdens" type="number" step="0.01" placeholder="density g/cm³" value="${c.density??''}" style="width:140px">
        </div>
        <div class="row" style="gap:6px;margin-top:4px;">
          <input id="cmp" type="number" step="0.1" placeholder="melting °C" value="${c.meltingPoint??''}" style="width:140px">
          <input id="cbp" type="number" step="0.1" placeholder="boiling °C" value="${c.boilingPoint??''}" style="width:140px">
        </div>
      </div>`);
      inspector.appendChild(phys);
      phys.querySelector('#cstate').onchange=(e)=>{ c.state = e.target.value||undefined; markDirty(); };
      phys.querySelector('#cdens').onchange=(e)=>{ const v=e.target.value; c.density = v===''? undefined : Number(v); markDirty(); };
      phys.querySelector('#cmp').onchange=(e)=>{ const v=e.target.value; c.meltingPoint = v===''? undefined : Number(v); markDirty(); };
      phys.querySelector('#cbp').onchange=(e)=>{ const v=e.target.value; c.boilingPoint = v===''? undefined : Number(v); markDirty(); };
      // Temperature tolerance (new thermal system)
      if (!c.tempTolerance) c.tempTolerance = { min:0, max:100, denature:120 };
      const tol = c.tempTolerance;
      const tolUI = html(`<div class="prop"><label>Temperature Tolerance</label>
        <div class="row" style="gap:4px;align-items:center;">
          <span class="muted">Min</span><input id="ct-min" type="number" value="${tol.min}" style="width:60px">
          <span class="muted">Max</span><input id="ct-max" type="number" value="${tol.max}" style="width:60px">
          <span class="muted">Denature</span><input id="ct-den" type="number" value="${tol.denature}" style="width:70px">
        </div>
        <div class="muted" style="margin-top:4px;font-size:11px;">Above Max: weakened; above Denature: destroyed or residue.</div>
      </div>`);
      inspector.appendChild(tolUI);
      setTimeout(()=>{
        const mIn = tolUI.querySelector('#ct-min'); const mAx = tolUI.querySelector('#ct-max'); const dEn = tolUI.querySelector('#ct-den');
        mIn.oninput = (e)=>{ tol.min = parseFloat(e.target.value)||tol.min; };
        mAx.oninput = (e)=>{ tol.max = parseFloat(e.target.value)||tol.max; };
        dEn.oninput = (e)=>{ tol.denature = parseFloat(e.target.value)||tol.denature; };
      },0);
      // Safety/behavioral
      const beh = html(`<div class="prop"><label>Behavior</label>
        <div class="row" style="gap:6px;">
          <select id="cpol">
            <option value="">(polarity)</option>
            <option value="nonpolar" ${c.polarity==='nonpolar'?'selected':''}>nonpolar</option>
            <option value="polar" ${c.polarity==='polar'?'selected':''}>polar</option>
          </select>
          <input id="ctox" type="range" min="0" max="3" step="1" value="${c.toxicity??0}">
          <div class="muted">Toxicity: ${(c.toxicity??0).toFixed(0)}/3</div>
        </div>
      </div>`);
      inspector.appendChild(beh);
      beh.querySelector('#cpol').onchange=(e)=>{ c.polarity = e.target.value||undefined; markDirty(); };
      const tox = beh.querySelector('#ctox'); tox.oninput=(e)=>{ c.toxicity = Number(e.target.value||0); beh.querySelector('.muted').textContent = `Toxicity: ${c.toxicity.toFixed(0)}/3`; markDirty(); };
      // Tags
      const tags = (c.tags||[]).join(',');
  const tEl = html(`<div class="prop"><label>Tags</label><input id="ctags" placeholder="Comma separated (e.g., nutrient,toxin,signal,structural,metabolic)" value="${tags}"><div class="muted">Common tags: nutrient, toxin, signal, structural, metabolic. Tags drive membranes, filters, and bubble behaviors.</div></div>`);
      inspector.appendChild(tEl);
      tEl.querySelector('#ctags').onchange = (e)=>{ const vals=e.target.value.split(',').map(s=>s.trim()).filter(Boolean); c.tags = vals; };
      // Description
      const desc = html(`<div class="prop"><label>Description</label><input id="cdesc" placeholder="Short description" value="${c.description||''}"></div>`);
      inspector.appendChild(desc);
      desc.querySelector('#cdesc').onchange=(e)=>{ c.description = (e.target.value||'')||undefined; markDirty(); };
      // Visual Scripting for Chemical (appearance/flow)
      const vs = html(`<div class="prop"><label>Visual Scripting</label>
        <div class="row" style="align-items:center;gap:6px;"><button id="cv-edit" class="tool">Open Visual Scripting</button><span class="muted">Set glow, speed, decay, and color rules.</span></div>
      </div>`);
      inspector.appendChild(vs);
      vs.querySelector('#cv-edit').onclick = () => openChemicalVisualEditor(c);
      // Usage + actions
      const usage = findChemicalUsage(c.id);
      const actions = html(`<div class=\"prop\"><label>Usage</label><div class=\"row\"><div class=\"muted\">${usage} reference(s)</div><span style=\"flex:1\"></span><button id=\"dup\">Duplicate</button><button id=\"del\" ${usage>0?'disabled':''}>Delete</button></div></div>`);
      inspector.appendChild(actions);
      actions.querySelector('#dup').onclick = ()=>{ const nc = duplicateChemical(c.id); if (nc){ state.selection = { type:'chem', id:nc.id }; updateInspector(); } };
      actions.querySelector('#del').onclick = ()=>{ if (confirm('Delete this chemical?')) deleteChemical(c.id); };
    }
  }

  function openChemicalVisualEditor(chem){
    const overlay = document.createElement('div'); overlay.style.position='fixed'; overlay.style.inset='0'; overlay.style.background=(state.ui.theme==='light'?'rgba(255,255,255,0.98)':'rgba(10,12,20,0.98)'); overlay.style.zIndex='10000'; overlay.style.display='flex'; overlay.style.flexDirection='column';
    const bar = document.createElement('div'); bar.className='title-bar'; bar.style.display='flex'; bar.style.justifyContent='space-between'; bar.style.alignItems='center'; bar.style.padding='8px 12px';
    const title = document.createElement('div'); title.textContent = `Chemical Visual Scripting: ${chem.name} (${chem.id})`; title.style.fontWeight='600';
    const right = document.createElement('div'); right.style.display='flex'; right.style.gap='8px';
    const btnSave = document.createElement('button'); btnSave.className='tool'; btnSave.textContent='Save';
    const btnClose = document.createElement('button'); btnClose.className='tool'; btnClose.textContent='Close'; btnClose.onclick=()=>overlay.remove();
    right.appendChild(btnSave); right.appendChild(btnClose); bar.appendChild(title); bar.appendChild(right); overlay.appendChild(bar);
    const body = document.createElement('div'); body.style.display='grid'; body.style.gridTemplateColumns='260px 1fr'; body.style.gap='8px'; body.style.padding='8px 12px'; body.style.flex='1';
    const palette = document.createElement('div'); palette.className='card'; palette.style.padding='10px'; palette.innerHTML = `<div style="font-weight:600;margin-bottom:6px;">Blocks</div>`;
    const btnGlow = document.createElement('button'); btnGlow.className='tool'; btnGlow.textContent='Glow'; btnGlow.style.display='block'; btnGlow.style.margin='4px 0';
    const btnSpeed = document.createElement('button'); btnSpeed.className='tool'; btnSpeed.textContent='Speed'; btnSpeed.style.display='block'; btnSpeed.style.margin='4px 0';
    const btnDecay = document.createElement('button'); btnDecay.className='tool'; btnDecay.textContent='Decay'; btnDecay.style.display='block'; btnDecay.style.margin='4px 0';
    const btnColorize = document.createElement('button'); btnColorize.className='tool'; btnColorize.textContent='Recolor'; btnColorize.style.display='block'; btnColorize.style.margin='4px 0';
    palette.appendChild(btnGlow); palette.appendChild(btnSpeed); palette.appendChild(btnDecay); palette.appendChild(btnColorize);
    const work = document.createElement('div'); work.className='card'; work.style.padding='10px'; work.style.overflow='auto';
    const list = document.createElement('div'); list.style.display='flex'; list.style.flexDirection='column'; list.style.gap='6px'; work.appendChild(list);
    body.appendChild(palette); body.appendChild(work); overlay.appendChild(body);
    document.body.appendChild(overlay);

    let blocks = Array.isArray(chem.props?.vblocks) ? JSON.parse(JSON.stringify(chem.props.vblocks)) : [];
    function render(){
      list.innerHTML='';
      blocks.forEach((b,i)=>{
        const row = document.createElement('div'); row.className='card'; row.style.padding='8px';
        const head = document.createElement('div'); head.className='row'; head.style.justifyContent='space-between';
        const label = document.createElement('div'); label.textContent = b.type; label.style.fontWeight='600';
        const controls = document.createElement('div'); controls.style.display='flex'; controls.style.gap='6px';
        const up = document.createElement('button'); up.className='secondary'; up.textContent='↑'; up.onclick=()=>{ if (i>0){ const t=blocks[i-1]; blocks[i-1]=blocks[i]; blocks[i]=t; render(); } };
        const down = document.createElement('button'); down.className='secondary'; down.textContent='↓'; down.onclick=()=>{ if (i<blocks.length-1){ const t=blocks[i+1]; blocks[i+1]=blocks[i]; blocks[i]=t; render(); } };
        const del = document.createElement('button'); del.className='secondary'; del.textContent='✕'; del.onclick=()=>{ blocks.splice(i,1); render(); };
        controls.appendChild(up); controls.appendChild(down); controls.appendChild(del);
        head.appendChild(label); head.appendChild(controls); row.appendChild(head);
        const editor = document.createElement('div'); editor.style.marginTop='6px'; editor.style.display='flex'; editor.style.gap='8px'; editor.style.alignItems='center';
        if (b.type==='Glow'){
          editor.append('Enabled'); const cb=document.createElement('input'); cb.type='checkbox'; cb.checked=!!b.on; cb.onchange=(e)=>{ b.on=!!e.target.checked; }; editor.appendChild(cb);
        } else if (b.type==='Speed'){
          editor.append('Scale'); const s=document.createElement('input'); s.type='number'; s.step='0.1'; s.min='0.1'; s.max='3'; s.value=(b.scale??1); s.onchange=(e)=>{ b.scale=parseFloat(e.target.value)||1; }; editor.appendChild(s);
        } else if (b.type==='Decay'){
          editor.append('Per-step'); const d=document.createElement('input'); d.type='number'; d.step='0.01'; d.min='0'; d.max='1'; d.value=(b.amount??0.0); d.onchange=(e)=>{ b.amount=parseFloat(e.target.value)||0; }; editor.appendChild(d);
        } else if (b.type==='Recolor'){
          editor.append('Color'); const c=document.createElement('input'); c.type='color'; c.value=(b.color||chem.color||'#ffffff'); c.onchange=(e)=>{ b.color=e.target.value; }; editor.appendChild(c);
        }
        row.appendChild(editor);
        list.appendChild(row);
      });
    }
    btnGlow.onclick=()=>{ blocks.push({ type:'Glow', on:true }); render(); };
    btnSpeed.onclick=()=>{ blocks.push({ type:'Speed', scale:1 }); render(); };
    btnDecay.onclick=()=>{ blocks.push({ type:'Decay', amount:0.0 }); render(); };
    btnColorize.onclick=()=>{ blocks.push({ type:'Recolor', color:chem.color||'#ffffff' }); render(); };
    render();

    btnSave.onclick=()=>{
      chem.props = { ...(chem.props||{}), vblocks: blocks };
      // materialize into simple props for runtime (glow, speed, decay, displayColor)
      let glow=false, speed=1, decay=0, displayColor=null;
      for (const b of blocks){ if (b.type==='Glow') glow=!!b.on; if (b.type==='Speed') speed=b.scale||1; if (b.type==='Decay') decay=b.amount||0; if (b.type==='Recolor') displayColor=b.color||displayColor; }
      chem.props.glow = glow; chem.props.speed = speed; chem.props.decay = decay; if (displayColor) chem.color = displayColor;
      overlay.remove(); markDirty();
    };
  }

  // ---------- UX: Hover highlight + quick inject popover ----------
  let hover = { type:null, id:null };
  let injectPopover = null;
  function setHover(h){ hover = h; }

  canvas.addEventListener('mousemove', () => {
    const hit = pick(mouse.worldX, mouse.worldY);
    setHover(hit || { type:null, id:null });
  });

  function showInjectPopover(organ){
    hideInjectPopover();
    const pop = document.createElement('div');
    pop.className = 'popover';
  // Position relative to canvas in CSS pixels
  const rect = canvas.getBoundingClientRect();
  const [sx, sy] = worldToScreen(organ.x, organ.y);
  // Convert from canvas pixels to CSS pixels
  const cssX = rect.left + sx * (rect.width / canvas.width);
  const cssY = rect.top + sy * (rect.height / canvas.height);
  pop.style.left = `${cssX + 10}px`;
  pop.style.top = `${cssY + 10}px`;
    pop.innerHTML = `<h4>Inject</h4>`;
    for (const c of state.chemicals){
      const b = document.createElement('button');
      b.className = 'tool';
      b.style.margin = '2px';
      b.textContent = c.id;
      b.style.borderColor = c.color; b.style.color=c.color;
      b.onclick = () => { injectChemical(organ.id, c.id, 1.0); };
      pop.appendChild(b);
    }
    document.body.appendChild(pop);
    injectPopover = pop;
    setTimeout(()=>document.addEventListener('click', hideInjectPopover, { once: true }), 0);
  }
  function hideInjectPopover(){
    if (injectPopover){ injectPopover.remove(); injectPopover = null; }
  }

  function html(str){ const d=document.createElement('div'); d.innerHTML=str.trim(); return d.firstChild; }

  // Nested editing navigation
  const navStack = [];
  function updateBreadcrumb(){
    if (!breadcrumb) return;
  if (navStack.length === 0){ breadcrumb.textContent = state.bodyName || 'Root'; if (btnBack) btnBack.style.display='none'; return; }
    if (btnBack) btnBack.style.display='inline-block';
  const names = [state.bodyName || 'Root', ...navStack.map(e => {
      const owner = e.organs.find(o=>o.id===e.ownerId) || { type:'organ', name:'' };
      return owner.name?.trim() || owner.type;
    })];
    breadcrumb.textContent = names.join(' / ');
  }
  function enterOrgan(organ){
  if (!organ) return;
  if (!organ.props.subsystem) organ.props.subsystem = { organs: [], connectors: [] };
  navStack.push({ organs: state.organs, connectors: state.connectors, ownerId: organ.id });
  state.organs = organ.props.subsystem.organs;
  state.connectors = organ.props.subsystem.connectors;
  state.selection = null;
  updateInspector();
  updateBreadcrumb();
  }
  function leaveOrgan(){
    if (navStack.length === 0) return;
    const frame = navStack.pop();
    const owner = frame.organs.find(o=>o.id===frame.ownerId);
    if (owner){ owner.props.subsystem = { organs: state.organs, connectors: state.connectors }; }
    state.organs = frame.organs;
    state.connectors = frame.connectors;
    state.selection = { type:'organ', id: frame.ownerId };
    updateInspector();
    updateBreadcrumb();
  }

  // ---------- Save/Load ----------
  function serializeGraph(organs, connectors){
    // deep serialize organ props with subsystem graphs
    const serOrgans = organs.map(o => ({
      ...o,
      props: {
        ...o.props,
        subsystem: o.props?.subsystem ? serializeGraph(o.props.subsystem.organs, o.props.subsystem.connectors) : null,
      },
    }));
  return { organs: serOrgans, connectors: connectors };
  }
  function exportJSON(){
    const root = serializeGraph(state.organs, state.connectors);
  const data = JSON.stringify({ version: 8, bodyName: state.bodyName, walls: state.walls, ...root, chemicals: state.chemicals, groups: state.groups, organisms: state.organisms, world: state.world }, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href=url; a.download='organism.json'; a.click();
    URL.revokeObjectURL(url);
  }

  function importJSONFile(file){
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const json = JSON.parse(reader.result);
  function inflateGraph(orgs, conns){
          const organs = (orgs||[]).map(o=>{
            const base = { name:'', props:defaultPropsFor(o.type), ...o };
            // inflate subsystem recursively
            const sub = o.props?.subsystem;
            let subsystem = null;
            if (sub && (sub.organs || sub.connectors)){
              const inflated = inflateGraph(sub.organs, sub.connectors);
              subsystem = { organs: inflated.organs, connectors: inflated.connectors };
            }
            base.props = { ...defaultPropsFor(o.type), ...(o.props||{}), subsystem };
            return base;
          });
          const connectors = (conns||[]).map(c=>({ type:'canal', props:{ enabled: true, ...(c?.props||{}) }, flow:[], pressure:0, ...c }));
          return { organs, connectors };
        }
    // Migrate legacy retina -> repro and legacy pump -> booster in input graph before inflate
    function migrateTypes(orgs){
      return (orgs||[]).map(o=>{
        let t = o.type;
        if (t === 'retina') t = 'repro';
        // Prior to split, 'pump' meant pressure; map to 'booster'
        if (t === 'pump' && (o.props && (o.props.pressure !== undefined || o.props.rate === undefined))){
          t = 'booster';
        }
        // Legacy 'hybrid' organ -> convert to 'custom' with mixer.parts
        if (t === 'hybrid'){
          const parts = Array.isArray(o.props?.parts) ? o.props.parts : [];
          const mixer = { parts: parts.map(p=>({ type: p.type, enabled: (p.enabled!==false), props: p.props||{} })) };
          const np = { ...(o.props||{}) };
          delete np.parts;
          np.mixer = mixer;
          t = 'custom';
          o = { ...o, type: t, props: np };
        }
        const props = { ...(o.props||{}) };
        if (o.type === 'retina'){
          // map some prop names
          const stage = (props.retinaStage ?? props.stage) ?? 0;
          const progress = (props.progress ?? 0);
          // drop retina-specific fields after mapping
          delete props.retinaStage; delete props.retinaCoreIds; delete props.retinaGroupId;
          props.stage = stage; props.progress = progress;
        }
        let subsystem = props.subsystem;
        if (subsystem && (subsystem.organs||subsystem.connectors)){
          const msub = { organs: migrateTypes(subsystem.organs), connectors: subsystem.connectors };
          props.subsystem = msub;
        }
        return { ...o, type: t, props };
      });
    }
    const migratedOrgs = migrateTypes(json.organs);
    const inflated = inflateGraph(migratedOrgs, json.connectors);
  state.organs = inflated.organs; state.connectors = inflated.connectors;
  state.chemicals = json.chemicals||DEFAULT_CHEMS;
  state.bodyName = json.bodyName || 'Untitled Body';
  // groups (systems)
  state.groups = (json.groups && typeof json.groups === 'object') ? json.groups : {};
  // Organisms
  state.organisms = (json.organisms && typeof json.organisms === 'object') ? json.organisms : {};
  // Migration: if organisms missing, create per-group organisms and move gender fields
  if (!json.organisms){
    for (const [gid, g] of Object.entries(state.groups||{})){
      const oid = rndId('orgm');
      state.organisms[oid] = { name: g.name||`Organism ${oid.slice(-3)}`, color: g.color||randomColor(), speed: g.speed||1, stamina: g.stamina??0.8, behavior: g.behavior||'wander', vx: g.vx||0, vy: g.vy||0, groupIds: [gid], ageTicks: g.ageTicks||0, nutrientIn: g.nutrientIn||0, gender: g.gender||randomGender(), mateCooldown: g.mateCooldown||0, autoReproduce: !!g.autoReproduce };
      g.organismId = oid;
      // strip group-level repro fields (kept in save for backward compat but no longer used)
    }
  } else {
    // ensure backrefs from groups to organisms
    for (const [oid, org] of Object.entries(state.organisms||{})){
      for (const gid of (org.groupIds||[])){ const g = state.groups[gid]; if (g) g.organismId = oid; }
    }
  }
  // world
  state.world = (json.world && typeof json.world === 'object') ? json.world : { mode:'build', buildLocked:false, mutations:{ enabled:true, rate:1 } };
  // Migrate legacy linear walls to circular bubbles if needed
  function migrateWalls(list){
    const res = [];
    for (const w of (list||[])){
      if (typeof w?.r === 'number'){
        res.push({ id: w.id || rndId('bubble'), x: w.x||0, y: w.y||0, r: w.r, type: w.type||'protect', props: { allowChemIds: w.props?.allowChemIds||[], allowTag: w.props?.allowTag ?? null, permeability: w.props?.permeability ?? 0.2, chemId: w.props?.chemId || 'A', rate: w.props?.rate ?? 0.02, targetTag: w.props?.targetTag || 'nutrient', color: w.props?.color || '#445', width: w.props?.width ?? 6 }, locked: !!w.locked });
      } else if ('x1' in (w||{}) && 'y1' in (w||{}) && 'x2' in (w||{}) && 'y2' in (w||{})){
        const cx = (w.x1 + w.x2) / 2; const cy = (w.y1 + w.y2) / 2; const r = Math.max(10, Math.hypot(w.x2-w.x1, w.y2-w.y1)/2);
        res.push({ id: w.id || rndId('bubble'), x: cx, y: cy, r, type: 'protect', props: { allowChemIds: [], allowTag: null, permeability: w.props?.permeability ?? 0.2, chemId: 'A', rate: 0.02, targetTag: 'nutrient', color: w.props?.color || '#445', width: w.props?.width ?? 6 }, locked: !!w.locked });
      } else {
        // Fallback: try to coerce to bubble with defaults
        const cx = w?.x ?? 0, cy = w?.y ?? 0, r = w?.r ?? 30;
        res.push({ id: w?.id || rndId('bubble'), x: cx, y: cy, r, type: w?.type || 'protect', props: { allowChemIds: w?.props?.allowChemIds||[], allowTag: w?.props?.allowTag ?? null, permeability: w?.props?.permeability ?? 0.2, chemId: w?.props?.chemId || 'A', rate: w?.props?.rate ?? 0.02, targetTag: w?.props?.targetTag || 'nutrient', color: w?.props?.color || '#445', width: w?.props?.width ?? 6 }, locked: !!w?.locked });
      }
    }
    return res;
  }
  state.walls = migrateWalls(json.walls);
        renderPalettes(); updateInspector(); status.textContent = 'Imported layout';
      } catch (e){ alert('Invalid JSON'); }
    };
    reader.readAsText(file);
  }

  // ---------- Main loop ----------
  let last = performance.now();
  function loop(now){
    const dt = (now - last) / 1000; last = now;
    if (state.running){
      // accumulate steps based on speed
      const steps = Math.max(1, Math.floor(state.speed));
      for (let i=0;i<steps;i++) step();
    }
  tickEffects(dt);
    draw();
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  // Initial world
  // Prepare Designer hooks
  try { compileGameScript(); } catch {}
  if (!(document.getElementById('title-screen')?.style.display !== 'none')){
  // Title visible: don't pre-seed a demo graph in Evolution Mode entry screen
  } else {
    addOrgan('pump', 200, 200);
    addOrgan('reactor', 340, 200);
    addOrgan('filter', 480, 200);
    addOrgan('sink', 620, 200);
    addConnector(state.organs[0].id, state.organs[1].id);
    addConnector(state.organs[1].id, state.organs[2].id);
    addConnector(state.organs[2].id, state.organs[3].id);
    injectChemical(state.organs[0].id, 'A', 1.0);
  }
  updateInspector();
  // Seed history after initial setup
  setTimeout(() => { if (!history.last) { pushHistory(); } }, 0);

  // Responsive, HiDPI-aware canvas sizing
  function resizeCanvas(){
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.floor(rect.width * dpr);
    const h = Math.floor(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h){
      canvas.width = w; canvas.height = h; ctx.setTransform(1,0,0,1,0,0);
    }
  }
  window.addEventListener('resize', resizeCanvas);
  resizeCanvas();
})();
