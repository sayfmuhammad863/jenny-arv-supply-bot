// JennyARV controller for battle.training Armor.
// Own design: BFS distance fields per objective in hello(), role assignment
// (APC captures heavy point, MBT supports halted for accuracy, scout takes a
// flank then joins, engineer smokes/mines the held point), contact memory,
// focus fire on weak/high-value targets, led shots, kiting bands, friendly
// lane check, artillery dodge. Reads all numbers from h.rules.
const FP = 65536, FULL = 4096;
let rules, map, side, fields = [], objectives = [], spawn = [0, 0], enemySpawn = [0, 0];
let memory = new Map(); // id -> {x,y,vx,vy,kind,hpFrac,tick}
let smokedAt = -999, minedAt = new Map();
let slotOf = new Map(); let focusId = 0, focusTick = -999;

const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angleTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
const angDiff = (a, b) => { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
function passable(x, y) { return passableTile(Math.floor(x / FP), Math.floor(y / FP)); }

// Dijkstra (terrain-speed weighted) distance field from an objective.
function makeField(ox, oy) {
  const W = map.width, H = map.height, N = W * H;
  const d = new Float32Array(N).fill(1e9);
  let sx = clamp(Math.floor(ox / FP), 0, W - 1), sy = clamp(Math.floor(oy / FP), 0, H - 1);
  if (!passableTile(sx, sy)) { // nudge to nearest passable ring
    outer: for (let r = 1; r < 8; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
      if (passableTile(sx + dx, sy + dy)) { sx += dx; sy += dy; break outer; }
  }
  // simple bucket queue by integer cost*2
  const buckets = new Map(); let cur = 0, remaining = 0;
  const push = (idx, c) => { const b = Math.round(c * 2); if (!buckets.has(b)) buckets.set(b, []); buckets.get(b).push(idx); remaining++; };
  d[sy * W + sx] = 0; push(sy * W + sx, 0);
  while (remaining > 0) {
    let b = buckets.get(cur);
    while (!b || !b.length) { cur++; b = buckets.get(cur); if (cur > 4000) return d; }
    const idx = b.pop(); remaining--;
    const x = idx % W, y = (idx / W) | 0, base = d[idx];
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]) {
      const nx = x + dx, ny = y + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx && dy && (!passableTile(x + dx, y) || !passableTile(x, y + dy))) continue;
      const rawSp = rules.terrainSpeed[map.terrain[ny * W + nx]] || FP;
      const sp = rawSp > 10 ? rawSp / FP : rawSp; // terrainSpeed is Q16.16
      const c = base + (dx && dy ? 1.414 : 1) / Math.max(0.25, sp);
      const ni = ny * W + nx;
      if (c < d[ni] - 0.001) { d[ni] = c; push(ni, c); }
    }
  }
  return d;
}
// waypoint: walk the gradient a few tiles toward the objective
function fieldWaypoint(field, x, y, steps) {
  const W = map.width;
  let tx = clamp(Math.floor(x / FP), 0, W - 1), ty = clamp(Math.floor(y / FP), 0, map.height - 1);
  for (let s = 0; s < steps; s++) {
    let best = field[ty * W + tx], bx = tx, by = ty;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = tx + dx, ny = ty + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx && dy && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue;
      const v = field[ny * W + nx];
      if (v < best - 0.001) { best = v; bx = nx; by = ny; }
    }
    if (bx === tx && by === ty) break;
    tx = bx; ty = by;
  }
  return [tx * FP + FP / 2, ty * FP + FP / 2];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "mbt", "mbt"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives = h.objectives || [];
    spawn = map.spawns[side]; enemySpawn = map.spawns[1 - side];
    fields = objectives.map(o => makeField(o.x, o.y));
    memory = new Map(); smokedAt = -999; minedAt = new Map(); focusId = 0; focusTick = -999;
    slotOf = new Map(); const cnt = {};
    for (const u of (h.units || [])) { const n = cnt[u.kind] || 0; slotOf.set(u.id, n); cnt[u.kind] = n + 1; }
  },
  tick(o) {
    const tick = o.tick;
    for (const c of o.contacts) {
      const rad = c.heading / FULL * 2 * Math.PI;
      memory.set(c.id, { id: c.id, x: c.x, y: c.y, vx: Math.cos(rad) * c.speed, vy: Math.sin(rad) * c.speed,
        kind: c.kind, hpFrac: c.hpFrac, tick, seen: true });
    }
    for (const [id, m] of memory) { m.seen = o.contacts.some(c => c.id === id); if (tick - m.tick > 160) memory.delete(id); }
    const seen = [...memory.values()].filter(m => m.seen);
    const alive = o.units.filter(u => u.alive);
    const centre = [map.width / 2 * FP, map.height / 2 * FP];
    const opensAt = rules.centreOpensAt || 0;

    // rank objectives: weight first, nearer our spawn preferred, centre late if gated
    const ranked = objectives.map((ob, i) => {
      const live = (o.objectives || [])[i] || ob;
      let score = ob.weight * 100 - dist(spawn[0] * FP, spawn[1] * FP, ob.x, ob.y) / FP * 0.7;
      if (tick < opensAt && dist(ob.x, ob.y, centre[0], centre[1]) < 12 * FP) score -= 250;
      if (live.owner === side && live.state === "held") score -= 60; // already ours: less need to pile in
      return { i, ob, live, score };
    }).sort((a, b) => b.score - a.score);
    const main = ranked[0], flank = ranked[1] || ranked[0];

    // shared focus: weakest heavy enemy seen; sticky while seen
    let focus = seen.find(m => m.id === focusId) || null;
    if (!focus || tick - focusTick > 120) {
      const heavies = seen.filter(m => ["mbt","artillery","missile"].includes(m.kind));
      const pool = heavies.length ? heavies : seen;
      focus = pool.slice().sort((a,b) => (a.hpFrac - b.hpFrac) || (a.id - b.id))[0] || null;
      if (focus) { focusId = focus.id; focusTick = tick; }
    } else focusTick = tick;
    const myScore = (o.score || [0,0])[side], foeScore = (o.score || [0,0])[1-side];
    const myHp = alive.reduce((a,u) => a + u.hp, 0);
    const foeHpEst = seen.reduce((a,m) => a + (m.hpFrac / FP) * (rules.units[m.kind]?.hp || 100), 0);
    const retreat = tick > 600 && myScore - foeScore > 500 && alive.length <= 2 && (seen.some(m => m.kind === "mbt" || m.kind === "artillery") || [...memory.values()].some(m => m.kind === "artillery"));
    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const hpFrac = u.hp / u.maxHp;

      // pick target: weak + valuable + in/near range; skip drones if gun can't hit air
      let target = null, tScore = -1e9, tDist = 0;
      for (const m of seen) {
        if (m.kind === "drone" && spec.gun && spec.gun.antiAir === false) continue;
        const d = dist(u.x, u.y, m.x, m.y);
        const range = spec.gun && spec.gun.maxRange ? spec.gun.maxRange : 8 * FP;
        if (d > range * 1.25) continue;
        const value = { missile: 30, artillery: 28, mbt: 26, apc: 18, engineer: 16, scout: 14, drone: 20 }[m.kind] || 10;
        const s = value + (1 - m.hpFrac / FP) * 45 - d / FP * 0.8;
        if (s > tScore) { tScore = s; target = m; tDist = d; }
      }
      if (focus && spec.gun && spec.gun.maxRange && focus.kind !== "drone") {
        const fd = dist(u.x, u.y, focus.x, focus.y);
        if (fd <= spec.gun.maxRange * 1.25) { target = focus; tDist = fd; }
      }
      const nearestEnemy = seen.length ? Math.min(...seen.map(m => dist(u.x, u.y, m.x, m.y))) : 1e12;

      // role goal: spread slots around objective, biased toward own spawn
      let goalIdx = main.i, offset = [0, 0];
      const slot = slotOf.get(u.id) || 0;
      if (u.kind === "scout") { goalIdx = flank.i; offset = [3 * FP, -3 * FP]; }
      else if (u.kind === "mbt") {
        if (slot === 0) { goalIdx = main.i; offset = [-4 * FP, 3 * FP]; }
        else if (slot === 1) { goalIdx = main.i; offset = [4 * FP, -3 * FP]; }
        else { goalIdx = main.i; offset = [0, 0]; }
      }
      else if (u.kind === "apc") { goalIdx = main.i; offset = [0, 0]; }
      else if (u.kind === "engineer") { goalIdx = main.i; offset = [2 * FP, 3 * FP]; }
      else if (u.kind === "artillery" || u.kind === "missile") { goalIdx = main.i; offset = [-8 * FP, 8 * FP]; }
      if (retreat && u.kind !== "scout") { goalIdx = flank.i; offset = [0,0]; }
      const ob = objectives[goalIdx];
      const obLive = (o.objectives || [])[goalIdx] || ob;
      if (retreat && u.kind !== "scout") { /* goal overridden below */ }
      // rotate offset so +y component points back toward own spawn
      const backA = Math.atan2(spawn[1] * FP - ob.y, spawn[0] * FP - ob.x);
      const ca = Math.cos(backA), sa = Math.sin(backA);
      let goalPoint = [ob.x + offset[0] * -sa + offset[1] * ca, ob.y + offset[0] * ca + offset[1] * sa];
      if (retreat && u.kind !== "scout") goalPoint = [spawn[0] * FP, spawn[1] * FP];
      // cohesion: do not enter centre alone; stage back until squad is together
      const allyNear = alive.filter(a => a.id !== u.id && dist(a.x,a.y,u.x,u.y) < 14 * FP).length;
      const squadSpread = alive.length > 1 ? Math.max(...alive.map(a => dist(a.x,a.y,u.x,u.y))) : 0;
      if (!retreat && u.kind === "mbt" && tick < 800 && squadSpread > 16 * FP && dist(u.x,u.y,ob.x,ob.y) < 14 * FP && allyNear === 0) {
        goalPoint = [ob.x + ca * 12 * FP, ob.y + sa * 12 * FP];
      }
      // anti-stalemate: late game, if centre contested/enemy and no enemy seen close, push exact centre
      const centreOb = objectives[main.i];
      if (!retreat && tick > 1200 && centreOb && dist(u.x,u.y,centreOb.x,centreOb.y) > 3 * FP && !seen.some(m => dist(m.x,m.y,u.x,u.y) < 16 * FP)) {
        goalPoint = [centreOb.x, centreOb.y];
      }
      if (!passable(goalPoint[0], goalPoint[1])) goalPoint = [ob.x, ob.y];
      const dGoal = dist(u.x, u.y, ob.x, ob.y);
      const inside = dGoal < (ob.radius || 4 * FP) * 0.85;

      // movement decision
      let moveTo = null, halt = false;
      // artillery dodge
      const danger = (o.incoming || []).find(s => s.ticks <= 25 && dist(u.x, u.y, s.x, s.y) < 4.5 * FP);
      if (danger) {
        const a = angleTo(danger.x, danger.y, u.x, u.y) / FULL * 2 * Math.PI;
        moveTo = [u.x + Math.cos(a) * 6 * FP, u.y + Math.sin(a) * 6 * FP];
      } else if (target && spec.gun && spec.gun.maxRange) {
        const range = spec.gun.maxRange;
        const band = u.kind === "mbt" ? [8 * FP, 18 * FP] : u.kind === "scout" ? [9 * FP, 14 * FP]
          : u.kind === "apc" ? [8 * FP, 12 * FP] : [6 * FP, 10 * FP];
        const hurt = hpFrac < 0.25;
        if (hurt && tDist < band[1]) { // kite away, keep shooting
          const a = angleTo(target.x, target.y, u.x, u.y) / FULL * 2 * Math.PI;
          moveTo = [u.x + Math.cos(a) * 8 * FP, u.y + Math.sin(a) * 8 * FP];
        } else if (tDist < band[0]) {
          const a = angleTo(target.x, target.y, u.x, u.y) / FULL * 2 * Math.PI;
          moveTo = [u.x + Math.cos(a) * 6 * FP, u.y + Math.sin(a) * 6 * FP];
        } else if (tDist > band[1] && !inside) {
          moveTo = [target.x, target.y];
        } else halt = true; // in band: stop for accuracy, hold ground
        // but if objective is unheld and we're far, keep pushing unless close to enemy
        if (!inside && dGoal > 14 * FP && tDist > range * 0.75) { moveTo = null; halt = false; }
      }
      if (!moveTo && !halt) {
        if (inside && obLive.owner === side) halt = true;
        else if (dist(u.x, u.y, goalPoint[0], goalPoint[1]) < 1.6 * FP) halt = true;
        else moveTo = fieldWaypoint(fields[goalIdx], u.x, u.y, 3);
      }
      // scout scouting: if no contact by mid-game, sweep toward enemy side objective
      if (u.kind === "scout" && !seen.length && tick > 1400 && inside) {
        const other = ranked.find(r => r.live.owner !== side) || main;
        moveTo = fieldWaypoint(fields[other.i], u.x, u.y, 3); halt = false;
      }

      if (inside && moveTo && !danger && hpFrac >= 0.32 && dist(moveTo[0], moveTo[1], ob.x, ob.y) > (ob.radius || 4 * FP)) { moveTo = null; halt = true; }
      if (target && !danger && tDist < 22 * FP && u.kind !== "scout" && o.canMove) {
        // fight facing the enemy (front armor); reverse out instead of exposing rear
        const want = angleTo(u.x, u.y, target.x, target.y);
        const d = angDiff(u.heading, want);
        order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
        const band = u.kind === "mbt" ? [8 * FP, 18 * FP] : [6 * FP, 12 * FP];
        const artyThreat = [...memory.values()].some(m => m.kind === "artillery" && tick - m.tick < 400);
        const leadAlone = alive.length > 1 && alive.every(a => a.id === u.id || dist(a.x,a.y,u.x,u.y) > 13 * FP);
        if (leadAlone && tDist < 20 * FP) order.throttle = -Math.round(FP * 0.5);
        else if (artyThreat && tDist >= band[0] && tDist <= band[1]) order.throttle = ((tick >> 5) % 2 ? -Math.round(FP * 0.5) : Math.round(FP * 0.5));
        else if (tDist < band[0] || (hpFrac < 0.3 && tDist < band[1])) order.throttle = -Math.round(FP * 0.5);
        else if (tDist > band[1] && !inside) order.throttle = Math.abs(d) > 640 ? Math.round(FP * 0.25) : FP;
        else order.throttle = 0;
        if (u.blocked) { order.throttle = FP; order.steer = (tick >> 4) % 2 ? FP : -FP; }
        moveTo = null; halt = true;
      }
      if (moveTo && o.canMove) {
        let want = angleTo(u.x, u.y, moveTo[0], moveTo[1]);
        if (!passable(u.x + Math.cos(want / FULL * 2 * Math.PI) * FP * 1.6, u.y + Math.sin(want / FULL * 2 * Math.PI) * FP * 1.6)) {
          for (const off of [256, -256, 512, -512, 768, -768, 1024, -1024]) {
            const a = (want + off) & (FULL - 1), r = a / FULL * 2 * Math.PI;
            if (passable(u.x + Math.cos(r) * FP * 1.6, u.y + Math.sin(r) * FP * 1.6)) { want = a; break; }
          }
        }
        // separation from allies
        for (const a of alive) {
          if (a.id === u.id) continue;
          const d = dist(u.x, u.y, a.x, a.y);
          if (d < 4.0 * FP && d > 0) want = (want + (angDiff(want, angleTo(a.x, a.y, u.x, u.y)) > 0 ? 180 : -180)) & (FULL - 1);
        }
        const d = angDiff(u.heading, want);
        order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
        order.throttle = Math.abs(d) > 640 ? Math.round(FP * 0.25) : FP;
        if (u.blocked) { order.throttle = -FP; order.steer = (tick >> 4) % 2 ? FP : -FP; }
      }

      // engineer abilities
      if (u.kind === "engineer" && u.charges) {
        if (u.charges.smoke > 0 && nearestEnemy < 15 * FP && tick - smokedAt > 320 && (hpFrac < 0.75 || seen.length >= 2)) {
          order.ability = "smoke"; smokedAt = tick;
        } else if (u.charges.mine > 0 && inside && !seen.length && tick - (minedAt.get(u.id) || -999) > 400) {
          order.ability = "mine"; minedAt.set(u.id, tick);
        }
      }

      // weapons
      if (target && spec.gun && spec.gun.mode === "direct") {
        const shellSpeed = spec.gun.shellSpeed || FP * 2;
        const tof = tDist / shellSpeed;
        const aim = [Math.round(target.x + target.vx * tof * 0.92), Math.round(target.y + target.vy * tof * 0.92)];
        order.aimAt = aim;
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aim[0], aim[1]))) <= (spec.gun.aimTolerance || 100);
        // friendly lane check
        let laneClear = true;
        for (const a of alive) {
          if (a.id === u.id || a.kind === "drone") continue;
          const vx = aim[0] - u.x, vy = aim[1] - u.y, L2 = vx * vx + vy * vy;
          const t = L2 ? ((a.x - u.x) * vx + (a.y - u.y) * vy) / L2 : 0;
          if (t > 0.05 && t < 0.95 && dist(a.x, a.y, u.x + vx * t, u.y + vy * t) < 1.1 * FP) { laneClear = false; break; }
        }
        if (u.reload === 0 && aimed && laneClear && tDist <= spec.gun.maxRange && (u.ammo === -1 || u.ammo > 0)) order.fire = true;
      } else if (target && u.kind === "engineer") {
        // MG fires straight ahead: face target when close
        if (tDist < 9 * FP) {
          const want = angleTo(u.x, u.y, target.x, target.y);
          const d = angDiff(u.heading, want);
          order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
          if (u.reload2 === 0 && Math.abs(d) < 90 && tDist <= 8 * FP) order.fire = true;
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
