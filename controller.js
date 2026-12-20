// JennyARV counter controller for battle.training (v10 candidate work).
// Own design built on Jenny's earlier field/role code: twin MBT screen that
// forces contact at the centre and hunts missile carriers, one missile
// carrier behind the screen that locks enemy drones first (blind them),
// then carriers, closing to firing geometry while the lock builds.
// Reads all numbers from h.rules.
const P = {
  draftPick: ["mbt", "mbt", "missile"],
  mbtChaseRange: 40,      // chase a seen carrier/heavy this far
  mbtBandLo: 13, mbtBandHi: 24, // halt-and-shoot band vs carrier
  mbtAdvanceReload: 35,   // advance while reload above this
  carrierRing: 31,        // missile carrier keeps this distance to lock target
  droneFirst: 1,          // missile locks enemy drone before heavies
  huntMemory: 500,        // ticks to hunt a remembered carrier
  centreBoth: 1,          // both MBTs to centre after it opens
  retreatHp: 0.30,
  scoutAaRange: 27,
  droneRing: 33,
  centreBack: 3.5,   // MBT centre spot this far toward own spawn from centre
  centreLat: 2.6,
  snipePush: 1,      // if hurt by unseen sniper, push to foe flank instead of parking
  bridgeStage: 0,
  droneScreen: 1,    // drone hovers over own screen instead of pushing centre
  bridgeDraft: 'mbt,missile,drone,scout',
  cityDraft: '',
  natureDraft: '',    // bridge: stage at own bridgehead, do not rush midspan
};
const FP = 65536, FULL = 4096;
let rules, map, side, fields = [], objectives = [], spawn = [0, 0], enemySpawn = [0, 0];
let memory = new Map(), slotOf = new Map(), blockedFor = new Map(), smokedAt = -999;
let lockId = 0, centreIdx = 0, homeFlankIdx = 0, foeFlankIdx = 0;
let shadowSpots = [], expoTicks = new Map();
let prevHp = new Map(), hurtAt = new Map(), mapFamily = '';
let lastPos = new Map(), stillSince = new Map(), escapeUntil = new Map(), blockedAt = new Map();
let everSeen = new Map(); // kind -> Set of ids
let lastMissileHit = -9999, lastDroneSeen = -9999;

const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angleTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
const angDiff = (a, b) => { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
function passable(x, y) { return passableTile(Math.floor(x / FP), Math.floor(y / FP)); }

// Dijkstra (terrain-speed weighted) distance field from an objective (Jenny base).
function makeField(ox, oy) {
  const W = map.width, H = map.height, N = W * H;
  const d = new Float32Array(N).fill(1e9);
  let sx = clamp(Math.floor(ox / FP), 0, W - 1), sy = clamp(Math.floor(oy / FP), 0, H - 1);
  if (!passableTile(sx, sy)) {
    outer: for (let r = 1; r < 8; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
      if (passableTile(sx + dx, sy + dy)) { sx += dx; sy += dy; break outer; }
  }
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
      const sp = rawSp > 10 ? rawSp / FP : rawSp;
      const c = base + (dx && dy ? 1.414 : 1) / Math.max(0.25, sp);
      const ni = ny * W + nx;
      if (c < d[ni] - 0.001) { d[ni] = c; push(ni, c); }
    }
  }
  return d;
}
function fieldWaypoint(field, x, y, steps) {
  const W = map.width;
  let tx = clamp(Math.floor(x / FP), 0, W - 1), ty = clamp(Math.floor(y / FP), 0, map.height - 1);
  for (let s = 0; s < steps; s++) {
    let best = field[ty * W + tx], bx = tx, by = ty;
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]) {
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


function tileH(tx, ty) { return map.heights[ty * map.width + tx] || 0; }
function rayBlocked(x, y, ang, maxTiles) {
  const h0 = tileH(clamp(Math.floor(x / FP),0,map.width-1), clamp(Math.floor(y / FP),0,map.height-1));
  for (let d = 1.0; d <= maxTiles; d += 0.5) {
    const px = x + Math.cos(ang) * d * FP, py = y + Math.sin(ang) * d * FP;
    const tx = Math.floor(px / FP), ty = Math.floor(py / FP);
    if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
    if (!passableTile(tx, ty)) return true;
    if (tileH(tx, ty) > h0 + 14) return true;
  }
  return false;
}
function computeShadowSpots() {
  shadowSpots = objectives.map(ob => {
    const r = (ob.radius || 5 * FP) / FP;
    const foeAng = Math.atan2(enemySpawn[1] * FP - ob.y, enemySpawn[0] * FP - ob.x);
    const spots = [];
    const cx = ob.x / FP, cy = ob.y / FP;
    for (let ty = Math.floor(cy - r - 4); ty <= cy + r + 4; ty++) for (let tx = Math.floor(cx - r - 4); tx <= cx + r + 4; tx++) {
      if (!passableTile(tx, ty)) continue;
      const px = (tx + 0.5) * FP, py = (ty + 0.5) * FP;
      const dOb = dist(px, py, ob.x, ob.y) / FP;
      if (dOb > r + 4) continue;
      let blocked = 0;
      for (const off of [-1.05, -0.7, -0.35, 0, 0.35, 0.7, 1.05]) if (rayBlocked(px, py, foeAng + off, 5)) blocked++;
      if (blocked >= 3) spots.push({ x: px, y: py, blocked, dOb });
    }
    return spots.sort((a, b) => b.blocked - a.blocked || a.dOb - b.dOb).slice(0, 14);
  });
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const fam = h.map && h.map.family;
    const famPick = fam === 'bridge' ? P.bridgeDraft : fam === 'city' ? P.cityDraft : fam === 'nature' ? P.natureDraft : '';
    const pick = famPick ? famPick.split(',') : P.draftPick;
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives = h.objectives || [];
    spawn = map.spawns[side]; enemySpawn = map.spawns[1 - side];
    fields = objectives.map(o => makeField(o.x, o.y)); computeShadowSpots(); expoTicks = new Map();
    memory = new Map(); blockedFor = new Map(); smokedAt = -999; lockId = 0;
    prevHp = new Map(); hurtAt = new Map(); mapFamily = h.map.family || '';
    lastPos = new Map(); stillSince = new Map(); escapeUntil = new Map(); blockedAt = new Map();
    everSeen = new Map(); lastMissileHit = -9999; lastDroneSeen = -9999;
    slotOf = new Map(); const cnt = {};
    for (const u of (h.units || [])) { const n = cnt[u.kind] || 0; slotOf.set(u.id, n); cnt[u.kind] = n + 1; }
    const centre = [map.width / 2 * FP, map.height / 2 * FP];
    centreIdx = objectives.map((ob, i) => ({ i, s: (ob.weight || 1) * 100 - dist(ob.x, ob.y, centre[0], centre[1]) / FP }))
      .sort((a, b) => b.s - a.s)[0]?.i ?? 0;
    const flanks = objectives.map((ob, i) => ({ i, d: dist(spawn[0] * FP, spawn[1] * FP, ob.x, ob.y) }))
      .filter(x => x.i !== centreIdx).sort((a, b) => a.d - b.d).map(x => x.i);
    homeFlankIdx = flanks[0] ?? centreIdx; foeFlankIdx = flanks[1] ?? homeFlankIdx;
  },
  tick(o) {
    const tick = o.tick;
    for (const c of o.contacts) {
      if (!everSeen.has(c.kind)) everSeen.set(c.kind, new Set());
      everSeen.get(c.kind).add(c.id);
      const rad = c.heading / FULL * 2 * Math.PI;
      memory.set(c.id, { id: c.id, x: c.x, y: c.y, vx: Math.cos(rad) * c.speed, vy: Math.sin(rad) * c.speed,
        kind: c.kind, hpFrac: c.hpFrac, tick, seen: true });
    }
    for (const [id, m] of memory) {
      m.seen = o.contacts.some(c => c.id === id);
      if (tick - m.tick > 900) memory.delete(id);
    }
    const seen = [...memory.values()].filter(m => m.seen);
    const remembered = [...memory.values()];
    const alive = o.units.filter(u => u.alive);
    const centreOb = objectives[centreIdx];
    const opensAt = rules.objectives?.centreOpensAt ?? rules.centreOpensAt ?? 500;
    const myScore = (o.score || [0, 0])[side], foeScore = (o.score || [0, 0])[1 - side];
    const lead = myScore - foeScore;
    const remaining = (rules.maxTicks || 4800) - tick;
    const totalWeight = objectives.reduce((a, ob) => a + (ob.weight || 1), 0);
    const fullHide = tick > 900 && lead > remaining * totalWeight * 0.92;
    const protect = tick > 700 && lead > 1500;

    const heaviesSeen = seen.filter(m => ["missile", "mbt", "artillery"].includes(m.kind));
    const dronesSeen = seen.filter(m => m.kind === "drone"); if (dronesSeen.length) lastDroneSeen = tick;
    const blindMode = tick > 800 && !heaviesSeen.length && !dronesSeen.length && tick - lastDroneSeen > 250;
    const antiMbt = (everSeen.get('mbt')?.size || 0) >= 2 && !everSeen.has('missile') && !everSeen.has('drone');
    // shared MBT focus: weakest seen heavy, sticky-ish by hp
    const focusHeavy = heaviesSeen.slice().sort((a, b) => (a.hpFrac - b.hpFrac) || (a.id - b.id))[0] || null;
    const rememberedHeavy = remembered.filter(m => ["missile", "mbt", "artillery"].includes(m.kind) && tick - m.tick < P.huntMemory)
      .sort((a, b) => (tick - a.tick) - (tick - b.tick))[0] || null;
    const mbts = alive.filter(u => u.kind === "mbt");
    const mbtCentroid = mbts.length
      ? [mbts.reduce((a, u) => a + u.x, 0) / mbts.length, mbts.reduce((a, u) => a + u.y, 0) / mbts.length]
      : [centreOb.x, centreOb.y];
    const backA = Math.atan2(spawn[1] * FP - centreOb.y, spawn[0] * FP - centreOb.x);
    const perpA = backA + Math.PI / 2;

    for (const u of o.units) {
      if (prevHp.has(u.id) && u.hp < prevHp.get(u.id)) { hurtAt.set(u.id, tick); if (prevHp.get(u.id) - u.hp >= 40) lastMissileHit = tick; }
      prevHp.set(u.id, u.hp);
      if (u.blocked) blockedAt.set(u.id, tick);
      if (u.alive && u.kind !== 'drone') {
        const lp = lastPos.get(u.id);
        if (!lp || dist(u.x, u.y, lp[0], lp[1]) > 1.2 * FP) { lastPos.set(u.id, [u.x, u.y]); stillSince.set(u.id, tick); }
        else if ((mapFamily !== 'nature' || tick - (blockedAt.get(u.id) || -999) < 160) && tick - (stillSince.get(u.id) || tick) > 110 && tick > (escapeUntil.get(u.id) || 0)) {
          escapeUntil.set(u.id, tick + 55); stillSince.set(u.id, tick);
        }
      }
    }
    for (const u of alive) {
      const spotted = dronesSeen.some(m => dist(u.x, u.y, m.x, m.y) < 36 * FP);
      expoTicks.set(u.id, spotted ? (expoTicks.get(u.id) || 0) + 1 : 0);
    }
    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const slot = slotOf.get(u.id) || 0;
      const hpFrac = u.hp / u.maxHp;
      let moveTo = null, halt = false, faceTo = null, moveFieldIdx = -1;

      // generic direct-fire target (mbt/scout/apc)
      let target = null, tDist = 0, tScore = -1e9;
      if (spec.gun && spec.gun.mode === "direct" && u.kind !== "missile") {
        for (const m of seen) {
          if (m.kind === "drone" && spec.gun.antiAir === false) continue;
          const d = dist(u.x, u.y, m.x, m.y);
          if (d > spec.gun.maxRange * 1.15) continue;
          const value = { missile: 40, artillery: 36, mbt: 34, apc: 20, engineer: 16, scout: 14, drone: 38 }[m.kind] || 10;
          const s = value + (1 - m.hpFrac / FP) * 50 - d / FP * 0.7 + (focusHeavy && m.id === focusHeavy.id ? 18 : 0);
          if (s > tScore) { tScore = s; target = m; tDist = d; }
        }
      }

      const danger = (o.incoming || []).find(s => s.ticks <= 25 && dist(u.x, u.y, s.x, s.y) < 4.5 * FP);
      if (danger && u.kind !== "drone") {
        const a = Math.atan2(u.y - danger.y, u.x - danger.x);
        moveTo = [u.x + Math.cos(a) * 6 * FP, u.y + Math.sin(a) * 6 * FP];
      } else if (fullHide) {
        const hidePt = [spawn[0] * FP + Math.cos(perpA) * (slot - 0.5) * 16 * FP,
                        spawn[1] * FP + Math.sin(perpA) * (slot - 0.5) * 16 * FP];
        if (dist(u.x, u.y, hidePt[0], hidePt[1]) < 2 * FP) halt = true; else moveTo = hidePt;
        faceTo = [enemySpawn[0] * FP, enemySpawn[1] * FP];
      } else if (u.kind === "mbt") {
        const chase = focusHeavy && dist(u.x, u.y, focusHeavy.x, focusHeavy.y) < (antiMbt ? 34 : P.mbtChaseRange) * FP ? focusHeavy : null;
        if (hpFrac < P.retreatHp && protect || (antiMbt && hpFrac < 0.22 && heaviesSeen.length >= 2)) {
          moveTo = [spawn[0] * FP, spawn[1] * FP];
          if (target) faceTo = [target.x, target.y];
        } else if (mapFamily !== 'city' && (expoTicks.get(u.id) || 0) > (mapFamily==='nature'?14:24) && !target && shadowSpots[centreIdx]?.length &&
                   dist(u.x, u.y, centreOb.x, centreOb.y) < 16 * FP && tick > 300) {
          // drone-spotted with no shot available: shift to a shadow tile
          // inside/near centre to break the enemy lock, keep contesting
          const spots = shadowSpots[centreIdx].filter(sp => sp.dOb <= (centreOb.radius || 5 * FP) / FP + 1);
          const pool = spots.length ? spots : shadowSpots[centreIdx];
          const dest = pool.slice().sort((a, b) => dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y))[slot % Math.min(3, pool.length)];
          if (dest && dist(u.x, u.y, dest.x, dest.y) > 1.6 * FP) moveTo = [dest.x, dest.y];
          else halt = true;
          faceTo = [enemySpawn[0] * FP, enemySpawn[1] * FP];
        } else if (hpFrac < 0.55 && tick < 1000 && alive.every(x => x.id === u.id || dist(u.x,u.y,x.x,x.y) > 13 * FP)) {
          moveTo = [mbtCentroid[0], mbtCentroid[1]];
          if (target) faceTo = [target.x, target.y];
        } else if (chase) {
          const d = dist(u.x, u.y, chase.x, chase.y);
          faceTo = [chase.x, chase.y];
          const bandHi = (antiMbt ? 16 : mapFamily === 'nature' ? 18 : P.mbtBandHi) * FP, bandLo = (antiMbt ? 8 : mapFamily === 'nature' ? 9 : P.mbtBandLo) * FP;
          if (d > bandHi && slot === 1 && chase.kind === 'missile' && mbts.length >= 2) {
            // pincer: cut the carrier's retreat lane toward its spawn
            const ra = Math.atan2(enemySpawn[1] * FP - chase.y, enemySpawn[0] * FP - chase.x);
            moveTo = [chase.x + Math.cos(ra) * 13 * FP - Math.sin(ra) * 6 * FP,
                      chase.y + Math.sin(ra) * 13 * FP + Math.cos(ra) * 6 * FP];
          }
          else if (d > bandHi) moveTo = [chase.x, chase.y];
          else if (d < bandLo) {
            const a = Math.atan2(u.y - chase.y, u.x - chase.x);
            moveTo = [u.x + Math.cos(a) * 7 * FP, u.y + Math.sin(a) * 7 * FP];
          } else if (!antiMbt && u.reload > P.mbtAdvanceReload && d > P.mbtBandLo * FP + 3 * FP) {
            moveTo = [chase.x, chase.y]; // close during reload, halt to shoot
          } else halt = true;
        } else if (blindMode && (!rememberedHeavy || tick - rememberedHeavy.tick > 250)) {
          const goalIdx = (slot === 1 && mbts.length >= 2) ? homeFlankIdx : centreIdx;
          const ob = objectives[goalIdx];
          const gp = goalIdx === centreIdx ? [ob.x + Math.cos(backA) * 2 * FP + Math.cos(perpA) * (slot ? 3 : -3) * FP, ob.y + Math.sin(backA) * 2 * FP + Math.sin(perpA) * (slot ? 3 : -3) * FP] : [ob.x, ob.y];
          if (dist(u.x, u.y, gp[0], gp[1]) < 1.8 * FP) { halt = true; faceTo = [enemySpawn[0] * FP, enemySpawn[1] * FP]; }
          else { moveTo = gp; moveFieldIdx = goalIdx; }
        } else if (!antiMbt && rememberedHeavy && tick > 350 && !(protect && hpFrac < 0.55)) {
          // hunt last-known carrier position (it must capture to score)
          const age = tick - rememberedHeavy.tick;
          const px = rememberedHeavy.x + rememberedHeavy.vx * Math.min(age, 120);
          const py = rememberedHeavy.y + rememberedHeavy.vy * Math.min(age, 120);
          if (dist(u.x, u.y, px, py) > 9 * FP) { moveTo = [px, py]; faceTo = [px, py]; }
          else { // search ring around last-known / objective it likely holds
            const ang = tick / 200 + slot * 2.6;
            moveTo = [px + Math.cos(ang) * 10 * FP, py + Math.sin(ang) * 10 * FP];
            faceTo = [px, py];
          }
        } else if (P.bridgeStage && mapFamily === 'bridge' && tick > opensAt &&
                   (o.objectives || [])[centreIdx]?.owner !== (1 - side) &&
                   (o.objectives || [])[centreIdx]?.state !== 'contested' &&
                   !(tick - (hurtAt.get(u.id) || -999) < 200 && heaviesSeen.length)) {
          // bridge: do not park on the midspan under drone-spotted missile fire.
          // Stage on our bank / home bridgehead; push when they take the centre.
          if (slot === 1) {
            const ob = objectives[homeFlankIdx];
            if (dist(u.x, u.y, ob.x, ob.y) < 2 * FP) { halt = true; faceTo = [centreOb.x, centreOb.y]; }
            else { moveTo = [ob.x, ob.y]; moveFieldIdx = homeFlankIdx; }
          } else {
            const gp = [centreOb.x + Math.cos(backA) * 13 * FP + Math.cos(perpA) * -2.5 * FP,
                        centreOb.y + Math.sin(backA) * 13 * FP + Math.sin(perpA) * -2.5 * FP];
            if (dist(u.x, u.y, gp[0], gp[1]) < 1.8 * FP) { halt = true; faceTo = [centreOb.x, centreOb.y]; }
            else { moveTo = gp; moveFieldIdx = centreIdx; }
          }
          if (target && tDist < spec.gun.maxRange) faceTo = [target.x, target.y];
        } else if (!antiMbt && P.snipePush && mapFamily !== 'bridge' && tick - (hurtAt.get(u.id) || -999) < 260 && !heaviesSeen.length && tick > 550 && mbts.length >= 2) {
          // being sniped via drone by a carrier we cannot see: do not park.
          // Push toward the foe flank objective where a capturing carrier sits.
          const ob = objectives[foeFlankIdx];
          moveTo = [ob.x, ob.y]; moveFieldIdx = foeFlankIdx; faceTo = [ob.x, ob.y];
        } else {
          // objective play: before centre opens, mbt1 takes home flank;
          // after, both contest centre (forces carriers into our range)
          let goalIdx = centreIdx;
          if (tick < opensAt && slot === 1 && !P.centreBoth) goalIdx = homeFlankIdx;
          else if (tick < opensAt && slot === 1) goalIdx = homeFlankIdx;
          const ob = objectives[goalIdx];
          const lat = (slot === 0 ? -1 : 1) * (mapFamily === 'nature' ? 4 : P.centreLat) * FP;
          const back = (goalIdx === centreIdx ? (mapFamily === 'nature' ? 4.5 : P.centreBack) : 0) * FP;
          const gp = [ob.x + Math.cos(perpA) * lat + Math.cos(backA) * back,
                      ob.y + Math.sin(perpA) * lat + Math.sin(backA) * back];
          if (dist(u.x, u.y, gp[0], gp[1]) < 1.8 * FP) { halt = true; faceTo = [enemySpawn[0] * FP, enemySpawn[1] * FP]; }
          else { moveTo = gp; moveFieldIdx = goalIdx; }
        }
        // if a target is in gun range but we are moving to objective, face it
        if (target && tDist < spec.gun.maxRange) faceTo = [target.x, target.y];
      } else if (u.kind === "missile") {
        // lock target: drone first (blind them), else weakest heavy, else any seen
        let lt = seen.find(m => m.id === lockId) || null;
        const droneCand = dronesSeen.slice().sort((a, b) => dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y))[0] || null;
        const heavyCand = heaviesSeen.slice().sort((a, b) =>
          ((a.hpFrac - b.hpFrac)) || (dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y)))[0] || null;
        const otherCand = seen.filter(m => m.kind !== "drone")
          .sort((a, b) => (a.hpFrac - b.hpFrac))[0] || null;
        // keep current lock if it is building and still seen (lock continuity)
        const keepLock = lt && u.lockTarget === lt.id && u.lockTicks > 0;
        if (!keepLock) {
          if (P.droneFirst && droneCand && dist(u.x, u.y, droneCand.x, droneCand.y) < 44 * FP) lt = droneCand;
          else if (heavyCand) lt = heavyCand;
          else if (droneCand) lt = droneCand;
          else lt = otherCand;
          lockId = lt ? lt.id : 0;
        }
        if (u.ammo === 0) {
          moveTo = [spawn[0] * FP, spawn[1] * FP];
          if (dist(u.x, u.y, moveTo[0], moveTo[1]) < 2.5 * FP) { moveTo = null; halt = true; }
        } else if (lt) {
          order.target = lt.id;
          const d = dist(u.x, u.y, lt.x, lt.y);
          faceTo = [lt.x, lt.y];
          // geometry: close/keep ring distance so lock completes in range
          const spotterNear = alive.some(a => a.id !== u.id && dist(a.x, a.y, lt.x, lt.y) < 22 * FP);
          const ring = (spotterNear ? P.carrierRing : 16.5) * FP;
          if (d > ring + 2 * FP) moveTo = [lt.x, lt.y];
          else if (d < ring - 9 * FP) {
            const a = Math.atan2(u.y - lt.y, u.x - lt.x);
            moveTo = [lt.x + Math.cos(a) * ring, lt.y + Math.sin(a) * ring];
          } else halt = true;
          const ld = d;
          if (u.reload === 0 && u.ammo > 0 && ld >= 6.5 * FP && ld <= 39 * FP &&
              u.lockTarget === lt.id && u.lockTicks >= (spec.gun.lockTicks || 50)) order.fire = true;
        } else if (rememberedHeavy && tick - rememberedHeavy.tick < 600 && (mbts.length === 0 || antiMbt)) {
          const age = tick - rememberedHeavy.tick;
          const px = rememberedHeavy.x + rememberedHeavy.vx * Math.min(age, 100);
          const py = rememberedHeavy.y + rememberedHeavy.vy * Math.min(age, 100);
          order.target = rememberedHeavy.id; faceTo = [px, py];
          if (dist(u.x, u.y, px, py) > 16 * FP) moveTo = [px, py]; else halt = true;
        } else if (blindMode) {
          const ob = objectives[mbts.length >= 2 ? foeFlankIdx : homeFlankIdx];
          if (dist(u.x, u.y, ob.x, ob.y) < 1.8 * FP) { halt = true; faceTo = [enemySpawn[0] * FP, enemySpawn[1] * FP]; }
          else { moveTo = [ob.x, ob.y]; moveFieldIdx = mbts.length >= 2 ? foeFlankIdx : homeFlankIdx; }
          if (rememberedHeavy) order.target = rememberedHeavy.id;
        } else {
          // no contact: stay behind MBT screen, offset toward spawn
          const gp = [mbtCentroid[0] + Math.cos(backA) * 11 * FP + Math.cos(perpA) * (slot ? 5 : -5) * FP,
                      mbtCentroid[1] + Math.sin(backA) * 11 * FP + Math.sin(perpA) * (slot ? 5 : -5) * FP];
          if (dist(u.x, u.y, gp[0], gp[1]) < 2 * FP) { halt = true; faceTo = [enemySpawn[0] * FP, enemySpawn[1] * FP]; }
          else moveTo = gp;
          // still send remembered target to restart lock the tick it reappears
          if (rememberedHeavy) order.target = rememberedHeavy.id;
        }
      } else if (u.kind === "drone") {
        const aa = seen.filter(m => ["scout", "apc", "engineer", "missile"].includes(m.kind))
          .sort((a, b) => dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y))[0];
        const locking = alive.some(a => a.kind === "missile" && a.lockTicks > 0);
        if (aa && dist(u.x, u.y, aa.x, aa.y) < P.droneRing * FP) {
          const a = Math.atan2(u.y - aa.y, u.x - aa.x);
          moveTo = [aa.x + Math.cos(a) * (P.droneRing + 2) * FP, aa.y + Math.sin(a) * (P.droneRing + 2) * FP];
        } else if (locking && seen.length) {
          halt = true; // do not break own lock
        } else {
          const gp = P.droneScreen
            ? [mbtCentroid[0] + Math.cos(backA) * 6 * FP + Math.cos(perpA) * (slot ? 8 : -8) * FP,
               mbtCentroid[1] + Math.sin(backA) * 6 * FP + Math.sin(perpA) * (slot ? 8 : -8) * FP]
            : [centreOb.x - Math.cos(backA) * 14 * FP + Math.cos(perpA) * (slot ? 10 : -10) * FP,
               centreOb.y - Math.sin(backA) * 14 * FP + Math.sin(perpA) * (slot ? 10 : -10) * FP];
          if (dist(u.x, u.y, gp[0], gp[1]) < 2.5 * FP) halt = true; else moveTo = gp;
        }
      } else if (u.kind === "scout") {
        const droneCand = dronesSeen.slice().sort((a, b) => dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y))[0];
        if (droneCand && dist(u.x, u.y, droneCand.x, droneCand.y) < (mapFamily === 'bridge' ? 17 : P.scoutAaRange) * FP) {
          // AA trap: intercept the spotter (lead it)
          const d = dist(u.x, u.y, droneCand.x, droneCand.y);
          const tof = d / (spec.gun.shellSpeed || FP * 2);
          moveTo = [droneCand.x + droneCand.vx * tof * 2, droneCand.y + droneCand.vy * tof * 2];
          if (d < 11 * FP) { moveTo = null; halt = true; }
          faceTo = [droneCand.x, droneCand.y];
        } else if (tick < opensAt || (o.objectives || [])[homeFlankIdx]?.owner !== side) {
          const ob = objectives[homeFlankIdx];
          if (dist(u.x, u.y, ob.x, ob.y) < 2 * FP) { halt = true; faceTo = [centreOb.x, centreOb.y]; }
          else { moveTo = [ob.x, ob.y]; moveFieldIdx = homeFlankIdx; }
        } else {
          // screen near MBTs for AA, offset lateral
          const gp = [mbtCentroid[0] + Math.cos(perpA) * 7 * FP, mbtCentroid[1] + Math.sin(perpA) * 7 * FP];
          if (dist(u.x, u.y, gp[0], gp[1]) < 2 * FP) { halt = true; faceTo = [enemySpawn[0] * FP, enemySpawn[1] * FP]; }
          else moveTo = gp;
        }
        if (target && tDist < spec.gun.maxRange) faceTo = [target.x, target.y];
      } else if (u.kind === "artillery") {
        const cand = heaviesSeen[0] || rememberedHeavy;
        if (cand && u.reload === 0 && u.ammo > 0) {
          const d = dist(u.x, u.y, cand.x, cand.y);
          if (d >= (spec.gun.minRange || 10 * FP) && d <= spec.gun.maxRange) {
            const flight = 40 + d / FP * 1; // ~2s + 0.05s/tile in ticks
            order.fire = [Math.round(cand.x + cand.vx * flight * 0.8), Math.round(cand.y + cand.vy * flight * 0.8)];
          }
        }
        const gp = [spawn[0] * FP + Math.cos(perpA) * 6 * FP, spawn[1] * FP + Math.sin(perpA) * 6 * FP];
        if (dist(u.x, u.y, gp[0], gp[1]) < 2 * FP) halt = true; else moveTo = gp;
        if (u.ammo === 0) moveTo = [spawn[0] * FP, spawn[1] * FP];
      } else { // apc / engineer: capture centre, smoke when locked-on threat near
        const ob = objectives[centreIdx];
        if (dist(u.x, u.y, ob.x, ob.y) < 2 * FP) { halt = true; faceTo = [enemySpawn[0] * FP, enemySpawn[1] * FP]; }
        else { moveTo = [ob.x, ob.y]; moveFieldIdx = centreIdx; }
        if (u.kind === "engineer" && u.charges && u.charges.smoke > 0 && heaviesSeen.length && tick - smokedAt > 320) {
          order.ability = "smoke"; smokedAt = tick;
        }
        if (target && tDist < (spec.gun?.maxRange || 0)) faceTo = [target.x, target.y];
      }

      // steering: face target while halted / in band; else drive to moveTo
      const blockedTicks = u.blocked ? (blockedFor.get(u.id) || 0) + 1 : 0;
      blockedFor.set(u.id, blockedTicks);
      if (o.canMove && tick < (escapeUntil.get(u.id) || 0) && u.kind !== 'drone' && !halt) {
        // wedged on terrain/building: reverse out with hard steer, then re-route
        order.throttle = -FP;
        order.steer = ((u.id + (tick >> 5)) % 2 ? FP : -FP);
      } else if (o.canMove) {
        if (moveTo) {
          let dest = moveTo;
          if (moveFieldIdx >= 0 && dist(u.x, u.y, dest[0], dest[1]) > 10 * FP && u.kind !== "drone")
            dest = fieldWaypoint(fields[moveFieldIdx], u.x, u.y, 4);
          let want = angleTo(u.x, u.y, dest[0], dest[1]);
          if (u.kind !== "drone" && !passable(u.x + Math.cos(want / FULL * 2 * Math.PI) * FP * 1.7, u.y + Math.sin(want / FULL * 2 * Math.PI) * FP * 1.7)) {
            for (const off of [256, -256, 512, -512, 768, -768, 1024, -1024]) {
              const a = (want + off) & (FULL - 1), r = a / FULL * 2 * Math.PI;
              if (passable(u.x + Math.cos(r) * FP * 1.7, u.y + Math.sin(r) * FP * 1.7)) { want = a; break; }
            }
          }
          // separation
          for (const a of alive) {
            if (a.id === u.id || a.kind === "drone" || u.kind === "drone") continue;
            const d = dist(u.x, u.y, a.x, a.y);
            if (d < 4.5 * FP && d > 0) want = (want + (angDiff(want, angleTo(a.x, a.y, u.x, u.y)) > 0 ? 160 : -160)) & (FULL - 1);
          }
          const d = angDiff(u.heading, want);
          order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
          order.throttle = Math.abs(d) > 700 ? Math.round(FP * 0.3) : FP;
          if (blockedTicks > 12) { order.throttle = -FP; order.steer = (tick >> 4) % 2 ? FP : -FP; }
        } else if (halt) {
          order.throttle = 0;
          if (faceTo) {
            const want = angleTo(u.x, u.y, faceTo[0], faceTo[1]);
            const d = angDiff(u.heading, want);
            order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
          }
        }
      }

      // direct weapons (mbt/scout/apc), led shots
      if (target && spec.gun && spec.gun.mode === "direct" && u.kind !== "missile") {
        const shellSpeed = spec.gun.shellSpeed || FP * 2;
        const tof = tDist / shellSpeed;
        const aim = [Math.round(target.x + target.vx * tof), Math.round(target.y + target.vy * tof)];
        order.aimAt = aim;
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aim[0], aim[1]))) <= (spec.gun.aimTolerance || 100) * 1.6;
        let laneClear = true;
        for (const a of alive) {
          if (a.id === u.id || a.kind === "drone") continue;
          const vx = aim[0] - u.x, vy = aim[1] - u.y, L2 = vx * vx + vy * vy;
          const t = L2 ? ((a.x - u.x) * vx + (a.y - u.y) * vy) / L2 : 0;
          if (t > 0.05 && t < 0.95 && dist(a.x, a.y, u.x + vx * t, u.y + vy * t) < 0.9 * FP) { laneClear = false; break; }
        }
        if (u.reload === 0 && aimed && laneClear && tDist <= spec.gun.maxRange && (u.ammo === -1 || u.ammo > 0)) order.fire = true;
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
