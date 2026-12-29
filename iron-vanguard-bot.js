// Iron Vanguard v1 - Custom Season 3 ("Combined Arms") Tank Commander Bot
// Built for battle.training (Armor s3.0.1: Nature, City, Giant Bridge)
//
// Core Architecture:
//   1. Map-aware 12-point draft: ["mbt", "missile", "drone", "scout"]
//      - Drone flies over buildings, rivers & gorges (36-tile sensor) to spot & keep missile data-link alive
//      - Missile carrier launches 70-dmg lofted rounds that bypass buildings & ridges (resupplies at spawn when dry)
//      - MBT anchors objectives, halts to shoot (0-deg move dispersion), avoids friendly-fire lines
//      - Scout hunts enemy drones (anti-air!), grabs flanks early, supports mid-map push at tick 500
//   2. Precomputed 4-connected BFS distance fields in hello(h) respecting h.rules.terrainSpeed[class] > 0
//      (handles terrain class 8 buildings cleanly without diagonal corner clipping)
//   3. Contact memory (20 s), shell lead prediction, artillery incoming dodge, and anti-deadlock unsticking.

const FP = 65536;
const FULL = 4096;
const HALF = 2048;

let rules, map, side, W, H;
let passGrid;          // Uint8Array: 1 if hull passable (terrainSpeed > 0), 0 otherwise
let clearance;         // Uint8Array: 0 if blocked, 1 if adjacent to obstacle, 2 if open interior
let spawnPos;          // [x, y] Q16.16
let enemySpawnPos;     // [x, y] Q16.16
let objFields = [];    // Int16Array BFS distance field per objective index
let spawnField = null; // Int16Array BFS distance field to own spawn (for resupply)
let objMeta = [];      // initial objective positions & weights
let memory = new Map(); // enemyId -> { id, kind, x, y, vx, vy, hpFrac, tick, seenNow }
let unitStuck = new Map(); // unitId -> { count, dir }
let lastSayTick = -999;

function dist(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}

function angDiff(a, b) {
  let d = (b - a) & (FULL - 1);
  return d > HALF ? d - FULL : d;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function tileIdx(tx, ty) {
  return ty * W + tx;
}

function isTilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx] === 1;
}

function isPosPassable(x, y) {
  return isTilePassable(Math.floor(x / FP), Math.floor(y / FP));
}

// 4-connected BFS distance field from a goal tile (costs 10 on road, 14 plain/bridge, 22 forest/ford)
// Uses bucketed dial-like / simple BFS in Int16Array for ultra-fast QuickJS hello() execution
function buildBfsField(goalTx, goalTy) {
  const N = W * H;
  const distArr = new Int16Array(N);
  distArr.fill(30000);

  // Snap goal to nearest passable tile if needed
  let gx = clamp(goalTx, 0, W - 1);
  let gy = clamp(goalTy, 0, H - 1);
  if (!isTilePassable(gx, gy)) {
    let found = false;
    for (let r = 1; r <= 8 && !found; r++) {
      for (let dy = -r; dy <= r && !found; dy++) {
        for (let dx = -r; dx <= r && !found; dx++) {
          if (isTilePassable(gx + dx, gy + dy)) {
            gx += dx;
            gy += dy;
            found = true;
          }
        }
      }
    }
  }

  const queue = new Int32Array(N);
  let head = 0;
  let tail = 0;
  const startIdx = gy * W + gx;
  distArr[startIdx] = 0;
  queue[tail++] = startIdx;

  while (head < tail) {
    const cur = queue[head++];
    const cd = distArr[cur];
    const cx = cur % W;
    const cy = (cur - cx) / W;

    // 4-connected neighbors ONLY (prevents diagonal building corner clipping in Season 3)
    if (cx + 1 < W) {
      const ni = cur + 1;
      if (passGrid[ni] && distArr[ni] > cd + 1) {
        distArr[ni] = cd + 1;
        queue[tail++] = ni;
      }
    }
    if (cx - 1 >= 0) {
      const ni = cur - 1;
      if (passGrid[ni] && distArr[ni] > cd + 1) {
        distArr[ni] = cd + 1;
        queue[tail++] = ni;
      }
    }
    if (cy + 1 < H) {
      const ni = cur + W;
      if (passGrid[ni] && distArr[ni] > cd + 1) {
        distArr[ni] = cd + 1;
        queue[tail++] = ni;
      }
    }
    if (cy - 1 >= 0) {
      const ni = cur - W;
      if (passGrid[ni] && distArr[ni] > cd + 1) {
        distArr[ni] = cd + 1;
        queue[tail++] = ni;
      }
    }
  }
  return distArr;
}

// Compute desired steering heading from a precomputed 4-connected BFS field, preferring open tiles over walls
function fieldHeading(field, ux, uy, fallbackGoal) {
  const tx = clamp(Math.floor(ux / FP), 0, W - 1);
  const ty = clamp(Math.floor(uy / FP), 0, H - 1);
  const curD = field[ty * W + tx];

  if (curD >= 29999) {
    return angleTo(ux, uy, fallbackGoal[0], fallbackGoal[1]);
  }

  // Look 2 steps along 4-connected gradient for smooth street & bridge steering
  let bx = tx, by = ty;
  for (let step = 0; step < 3; step++) {
    let bestScore = field[by * W + bx] * 10 - (clearance[by * W + bx] > 1 ? 2 : 0);
    let nx = bx, ny = by;
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (let i = 0; i < 4; i++) {
      const cx = bx + dirs[i][0];
      const cy = by + dirs[i][1];
      if (cx < 0 || cy < 0 || cx >= W || cy >= H) continue;
      const idx = cy * W + cx;
      if (!passGrid[idx]) continue;
      const d = field[idx];
      // Slight preference for centre-of-lane tiles (clearance >= 2) and roads (terrain 5)
      const bonus = (clearance[idx] >= 2 ? 3 : 0) + (map.terrain[idx] === 5 ? 2 : 0);
      const sc = d * 10 - bonus;
      if (sc < bestScore) {
        bestScore = sc;
        nx = cx;
        ny = cy;
      }
    }
    if (nx === bx && ny === by) break;
    bx = nx;
    by = ny;
  }

  const targetX = bx * FP + (FP >> 1);
  const targetY = by * FP + (FP >> 1);
  return angleTo(ux, uy, targetX, targetY);
}

// Check if any living friendly ground hull sits too close to a direct firing line
function friendlyInLineOfFire(shooter, tx, ty, allUnits) {
  const dx = tx - shooter.x;
  const dy = ty - shooter.y;
  const segLenSq = dx * dx + dy * dy;
  if (segLenSq < 1) return false;
  const safeDistSq = (FP * 1.45) * (FP * 1.45);

  for (let i = 0; i < allUnits.length; i++) {
    const f = allUnits[i];
    if (!f.alive || f.id === shooter.id) continue;
    if (rules.units[f.kind]?.air) continue; // direct ground shells pass under drones
    const fx = f.x - shooter.x;
    const fy = f.y - shooter.y;
    const proj = (fx * dx + fy * dy) / segLenSq;
    if (proj <= 0.02 || proj >= 0.98) continue;
    const px = shooter.x + dx * proj;
    const py = shooter.y + dy * proj;
    const ex = f.x - px;
    const ey = f.y - py;
    if (ex * ex + ey * ey < safeDistSq) return true;
  }
  return false;
}

// Simple tile-level direct-fire check (blocks on terrain class 8 buildings and class 6 ruins)
function hasRoughDirectShot(ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const dTiles = Math.hypot(dx, dy) / FP;
  const steps = Math.max(2, Math.ceil(dTiles * 1.4));
  let forestCount = 0;
  let lastIdx = -1;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const tx = Math.floor((ax + dx * t) / FP);
    const ty = Math.floor((ay + dy * t) / FP);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
    const idx = ty * W + tx;
    if (idx === lastIdx) continue;
    lastIdx = idx;
    const terr = map.terrain[idx];
    if (terr === 6 || terr === 8) return false;
    if (terr === 1) {
      forestCount++;
      if (forestCount >= 4) return false;
    }
  }
  return true;
}

// Lead a moving contact based on shellSpeed
function leadTarget(u, contact, spec) {
  const shellSpd = spec.gun?.shellSpeed || 0;
  if (!shellSpd || !contact.speed) return [Math.round(contact.x), Math.round(contact.y)];
  const d = dist(u.x, u.y, contact.x, contact.y);
  const flightTicks = clamp(d / shellSpd, 0, 16);
  const rad = (contact.heading / FULL) * 2 * Math.PI;
  const lx = clamp(Math.round(contact.x + Math.cos(rad) * contact.speed * flightTicks * 0.78), FP, (W - 1) * FP);
  const ly = clamp(Math.round(contact.y + Math.sin(rad) * contact.speed * flightTicks * 0.78), FP, (H - 1) * FP);
  return [lx, ly];
}

// Priority value for targeting enemies
function threatWeight(kind) {
  switch (kind) {
    case "mbt": return 1.35;
    case "missile": return 1.30;
    case "artillery": return 1.25;
    case "apc": return 1.15;
    case "drone": return 1.05;
    case "engineer": return 1.00;
    case "scout": return 0.95;
    default: return 1.0;
  }
}

// Compute safe obstacle-aware steering for ground units
function computeGroundDrive(u, spec, wantAngle, preferReverse) {
  const order = {};
  let st = unitStuck.get(u.id);
  if (!st) { st = { count: 0, dir: 1 }; unitStuck.set(u.id, st); }

  if (u.blocked) {
    st.count = Math.min(18, st.count + 4);
    if (st.count >= 12) st.dir = -st.dir;
  } else if (st.count > 0) {
    st.count--;
  }

  if (st.count > 4) {
    order.throttle = -FP;
    order.steer = st.dir * FP;
    return order;
  }

  // Verify immediate forward tile is passable; fan out slightly if heading clips a wall
  let finalWant = wantAngle;
  const checkDist = FP * 1.35;
  const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024];
  for (let i = 0; i < offsets.length; i++) {
    const cand = (wantAngle + offsets[i]) & (FULL - 1);
    const rad = (cand / FULL) * 2 * Math.PI;
    const nx = u.x + Math.cos(rad) * checkDist;
    const ny = u.y + Math.sin(rad) * checkDist;
    if (isPosPassable(nx, ny)) {
      finalWant = cand;
      break;
    }
  }

  const diff = angDiff(u.heading, finalWant);
  order.steer = clamp(Math.round((diff / spec.turnRate) * FP), -FP, FP);
  if (Math.abs(diff) > 900) {
    order.throttle = preferReverse ? -Math.round(FP * 0.4) : Math.round(FP * 0.15);
  } else if (Math.abs(diff) > 450) {
    order.throttle = Math.round(FP * 0.55);
  } else {
    order.throttle = FP;
  }
  return order;
}

// Check if unit is threatened by incoming artillery and return escape heading
function dodgeIncomingHeading(u, incoming) {
  if (!incoming || !incoming.length) return null;
  let closest = null;
  let bestD = FP * 4.8;
  for (let i = 0; i < incoming.length; i++) {
    const inc = incoming[i];
    const d = dist(u.x, u.y, inc.x, inc.y);
    if (d < bestD) {
      bestD = d;
      closest = inc;
    }
  }
  if (!closest) return null;
  return angleTo(closest.x, closest.y, u.x, u.y);
}

// Pick best objective index for a ground unit (respecting Season 3 centreOpensAt: 500!)
function pickObjectiveIndex(o, u, role) {
  const objs = o.objectives || [];
  if (!objs.length) return -1;

  const centreUnlock = rules.centreOpensAt || 0;
  const centreSoon = o.tick >= Math.max(0, centreUnlock - 80);

  let bestIdx = 0;
  let bestScore = -1e9;
  const cx = (W >> 1) * FP;
  const cy = (H >> 1) * FP;

  for (let i = 0; i < objs.length; i++) {
    const obj = objs[i];
    const isCentre = dist(obj.x, obj.y, cx, cy) < FP * 14;

    // Before centre opens, prioritize flanks unless it's almost open
    if (isCentre && !centreSoon && objs.length > 1) continue;

    const tx = clamp(Math.floor(u.x / FP), 0, W - 1);
    const ty = clamp(Math.floor(u.y / FP), 0, H - 1);
    const bfsSteps = objFields[i] ? objFields[i][ty * W + tx] : dist(u.x, u.y, obj.x, obj.y) / FP;
    const d = Math.max(3, bfsSteps);

    let urgency = obj.weight * 12;
    if (obj.owner === side && obj.state === "held") {
      // Keep light guard on our heavy objective, otherwise push unheld ones
      urgency *= (role === "mbt" && obj.weight >= 3) ? 0.45 : 0.18;
    } else if (obj.state === "contested") {
      urgency *= 1.55;
    } else if (obj.owner !== null && obj.owner !== side) {
      urgency *= 1.35;
    }

    // Scout favours closest unheld flank early
    if (role === "scout" && !isCentre && o.tick < 600) urgency *= 1.3;
    // MBT favours highest weight centre once open
    if (role === "mbt" && isCentre && centreSoon) urgency *= 1.45;

    const score = urgency / (4 + d * 0.28);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    // Season 3 Combined Arms powerhouse: MBT (4) + Missile (4) + Drone (2) + Scout (2) = 12
    const pick = ["mbt", "missile", "drone", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget && pick.every(k => d.roster.includes(k))) return pick;
    return undefined;
  },

  hello(h) {
    rules = h.rules;
    map = h.map;
    side = h.side;
    W = map.width;
    H = map.height;

    memory = new Map();
    unitStuck = new Map();
    lastSayTick = -999;

    // 1. Build passability & clearance grids from rules.terrainSpeed[class] > 0
    const N = W * H;
    passGrid = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      passGrid[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    }
    clearance = new Uint8Array(N);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const idx = y * W + x;
        if (!passGrid[idx]) {
          clearance[idx] = 0;
          continue;
        }
        let openNbrs = 0;
        if (x > 0 && passGrid[idx - 1]) openNbrs++;
        if (x + 1 < W && passGrid[idx + 1]) openNbrs++;
        if (y > 0 && passGrid[idx - W]) openNbrs++;
        if (y + 1 < H && passGrid[idx + W]) openNbrs++;
        clearance[idx] = openNbrs === 4 ? 2 : 1;
      }
    }

    const sp = map.spawns[side];
    const esp = map.spawns[1 - side];
    spawnPos = [sp[0] * FP + (FP >> 1), sp[1] * FP + (FP >> 1)];
    enemySpawnPos = [esp[0] * FP + (FP >> 1), esp[1] * FP + (FP >> 1)];

    // 2. Precompute 4-connected BFS fields for each objective + own spawn
    objMeta = h.objectives || [];
    objFields = objMeta.map(o => buildBfsField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    spawnField = buildBfsField(sp[0], sp[1]);
  },

  tick(o) {
    // 1. Refresh contact memory (remember enemy positions for 360 ticks / 18 s)
    for (const m of memory.values()) m.seenNow = false;
    for (let i = 0; i < o.contacts.length; i++) {
      const c = o.contacts[i];
      const rad = (c.heading / FULL) * 2 * Math.PI;
      memory.set(c.id, {
        id: c.id,
        kind: c.kind,
        x: c.x,
        y: c.y,
        heading: c.heading,
        speed: c.speed,
        vx: Math.cos(rad) * c.speed,
        vy: Math.sin(rad) * c.speed,
        hpFrac: c.hpFrac,
        tick: o.tick,
        seenNow: true,
      });
    }
    for (const [id, m] of memory.entries()) {
      if (o.tick - m.tick > 360) memory.delete(id);
    }

    const units = [];
    const aliveContacts = o.contacts;
    const livingFriendly = o.units.filter(u => u.alive);

    // Find our missile carrier to help drone orbit near lockable targets
    const myMissile = livingFriendly.find(u => u.kind === "missile" && (u.ammo === -1 || u.ammo > 0));
    const myMbt = livingFriendly.find(u => u.kind === "mbt");

    for (let i = 0; i < o.units.length; i++) {
      const u = o.units[i];
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };

      // ---------------- DRONE (Air Spotter & Data-Link) ----------------
      if (u.kind === "drone") {
        if (o.canMove) {
          // Stay alive: dodge enemy anti-air (scouts, apcs, engineers) within 19 tiles!
          let aaThreat = null;
          let closestAA = FP * 19.5;
          for (let j = 0; j < aliveContacts.length; j++) {
            const c = aliveContacts[j];
            if (c.kind === "scout" || c.kind === "apc" || c.kind === "missile") {
              const d = dist(u.x, u.y, c.x, c.y);
              if (d < closestAA) {
                closestAA = d;
                aaThreat = c;
              }
            }
          }

          let want;
          if (aaThreat) {
            // Pull back toward spawn/missile while keeping sensor (36 tiles!) on enemy
            want = angleTo(aaThreat.x, aaThreat.y, u.x, u.y);
          } else if (myMissile && myMissile.lockTarget) {
            // Keep tracking the missile's locked target from safe 23-tile standoff!
            const lt = memory.get(myMissile.lockTarget);
            if (lt) {
              const d = dist(u.x, u.y, lt.x, lt.y);
              if (d < FP * 21) {
                want = angleTo(lt.x, lt.y, u.x, u.y);
              } else if (d > FP * 28) {
                want = angleTo(u.x, u.y, lt.x, lt.y);
              } else {
                // Orbit tangentially around target
                want = (angleTo(u.x, u.y, lt.x, lt.y) + 1024) & (FULL - 1);
              }
            } else {
              want = angleTo(u.x, u.y, enemySpawnPos[0], enemySpawnPos[1]);
            }
          } else if (aliveContacts.length > 0) {
            // Spot highest-value enemy from ~25 tiles standoff
            let vip = aliveContacts[0];
            for (let j = 1; j < aliveContacts.length; j++) {
              if (threatWeight(aliveContacts[j].kind) > threatWeight(vip.kind)) vip = aliveContacts[j];
            }
            const d = dist(u.x, u.y, vip.x, vip.y);
            if (d < FP * 22) want = angleTo(vip.x, vip.y, u.x, u.y);
            else if (d > FP * 29) want = angleTo(u.x, u.y, vip.x, vip.y);
            else want = (angleTo(u.x, u.y, vip.x, vip.y) + 1024) & (FULL - 1);
          } else {
            // Patrol across objectives / toward enemy half to spot first
            const patrolList = objMeta.length ? objMeta : [{ x: (W >> 1) * FP, y: (H >> 1) * FP }];
            const pt = patrolList[Math.floor(o.tick / 220) % patrolList.length];
            const gx = (pt.x * 2 + enemySpawnPos[0]) / 3;
            const gy = (pt.y * 2 + enemySpawnPos[1]) / 3;
            want = angleTo(u.x, u.y, gx, gy);
          }

          const diff = angDiff(u.heading, want);
          order.steer = clamp(Math.round((diff / spec.turnRate) * FP), -FP, FP);
          order.throttle = Math.abs(diff) > 700 ? Math.round(FP * 0.45) : FP;
        }
        units.push(order);
        continue;
      }

      // ---------------- MISSILE CARRIER (Long-Range Guided Over-Building Striker) ----------------
      if (u.kind === "missile") {
        const minR = spec.gun.minRange;
        const maxR = spec.gun.maxRange;
        const needResupply = u.ammo === 0;

        // 1. Target locking (MUST send target every single tick including fire tick!)
        let chosen = null;
        if (!needResupply && aliveContacts.length > 0) {
          // Sticky lock: keep current lockTarget if still visible & in range!
          if (u.lockTarget) {
            for (let j = 0; j < aliveContacts.length; j++) {
              const c = aliveContacts[j];
              if (c.id === u.lockTarget) {
                const d = dist(u.x, u.y, c.x, c.y);
                if (d >= minR && d <= maxR) {
                  chosen = c;
                  break;
                }
              }
            }
          }
          // Otherwise pick highest priority in-range target (prefer non-drones unless only drone)
          if (!chosen) {
            let bestSc = -1e9;
            for (let j = 0; j < aliveContacts.length; j++) {
              const c = aliveContacts[j];
              const d = dist(u.x, u.y, c.x, c.y);
              if (d < minR || d > maxR) continue;
              let sc = threatWeight(c.kind) * 100 - (d / FP) * 0.8;
              if (c.kind === "drone") sc -= 45; // save 70-dmg missiles for heavy armor
              if (c.hpFrac < 32768) sc += 18;   // finish wounded targets
              if (sc > bestSc) {
                bestSc = sc;
                chosen = c;
              }
            }
          }
          if (chosen) {
            order.target = chosen.id;
            order.aimAt = [Math.round(chosen.x), Math.round(chosen.y)];
            if (u.reload === 0 && u.lockTarget === chosen.id && u.lockTicks + 1 >= spec.gun.lockTicks) {
              order.fire = true;
            }
          }
        }

        // 2. Movement: dodge artillery, resupply at spawn if ammo==0, else hold safe 22-35 tile standoff
        if (o.canMove) {
          const dodge = dodgeIncomingHeading(u, o.incoming);
          if (dodge !== null) {
            Object.assign(order, computeGroundDrive(u, spec, dodge, false));
          } else if (needResupply) {
            const dSpawn = dist(u.x, u.y, spawnPos[0], spawnPos[1]);
            if (dSpawn > FP * 2.2) {
              const want = fieldHeading(spawnField, u.x, u.y, spawnPos);
              Object.assign(order, computeGroundDrive(u, spec, want, false));
            } else {
              order.throttle = 0;
            }
          } else {
            // Check nearest visible enemy to maintain standoff distance (avoid close brawls!)
            let nearest = null;
            let nearD = Infinity;
            for (let j = 0; j < aliveContacts.length; j++) {
              const d = dist(u.x, u.y, aliveContacts[j].x, aliveContacts[j].y);
              if (d < nearD) { nearD = d; nearest = aliveContacts[j]; }
            }

            if (nearest && nearD < FP * 17) {
              // Too close: kite backward toward spawn!
              const want = fieldHeading(spawnField, u.x, u.y, spawnPos);
              Object.assign(order, computeGroundDrive(u, spec, want, false));
            } else if (chosen) {
              // Already locked on a valid target at safe range -> park still!
              order.throttle = 0;
            } else if (nearest && nearD > maxR * 0.92) {
              // Advance into missile range
              const want = angleTo(u.x, u.y, nearest.x, nearest.y);
              Object.assign(order, computeGroundDrive(u, spec, want, false));
            } else {
              // Move halfway toward our MBT / primary objective to stay in support range (~28 tiles)
              const objIdx = pickObjectiveIndex(o, u, "missile");
              if (objIdx >= 0) {
                const obj = o.objectives[objIdx];
                const dObj = dist(u.x, u.y, obj.x, obj.y);
                if (dObj > FP * 30) {
                  const want = fieldHeading(objFields[objIdx], u.x, u.y, [obj.x, obj.y]);
                  Object.assign(order, computeGroundDrive(u, spec, want, false));
                } else {
                  order.throttle = 0;
                }
              }
            }
          }
        }
        units.push(order);
        continue;
      }

      // ---------------- MBT / SCOUT / APC / OTHER DIRECT-FIRE UNITS ----------------
      const isMbt = u.kind === "mbt";
      const isScout = u.kind === "scout";
      const antiAir = Boolean(spec.gun?.antiAir);
      const maxR = spec.gun?.maxRange || FP * 18;
      const needAmmo = u.ammo === 0;

      // Pick best direct-fire target
      let target = null;
      let targetScore = -1e9;
      let targetDist = Infinity;

      for (let j = 0; j < aliveContacts.length; j++) {
        const c = aliveContacts[j];
        if (c.kind === "drone" && !antiAir) continue; // MBT cannon passes underneath drones in s3!
        const d = dist(u.x, u.y, c.x, c.y);
        if (d > maxR * 1.35) continue;

        let sc = threatWeight(c.kind) * 60 - (d / FP) * 2.2;
        if (c.kind === "drone" && isScout) sc += 55; // Scout shoots down enemy spotter drone!
        if (c.hpFrac <= 24576) sc += 32; // Finish low-HP targets quickly
        if (d <= maxR && hasRoughDirectShot(u.x, u.y, c.x, c.y)) sc += 35;

        if (sc > targetScore) {
          targetScore = sc;
          target = c;
          targetDist = d;
        }
      }

      // Aiming & Firing (with lead + friendly-fire check + halt-to-shoot stability)
      let wantHaltToShoot = false;
      if (target && spec.gun?.mode === "direct") {
        const aimPt = leadTarget(u, target, spec);
        order.aimAt = aimPt;
        const aimAng = angleTo(u.x, u.y, aimPt[0], aimPt[1]);
        const aimed = Math.abs(angDiff(u.turret, aimAng)) <= spec.gun.aimTolerance;
        const inRange = targetDist <= maxR * 1.12; // allow slight height advantage bonus
        const clearLine = !friendlyInLineOfFire(u, aimPt[0], aimPt[1], o.units);
        const clearTerrain = hasRoughDirectShot(u.x, u.y, target.x, target.y);

        if (inRange && clearLine && clearTerrain) {
          if (isMbt && u.reload <= 8) wantHaltToShoot = true;
          if (isScout && u.reload <= 3 && targetDist < maxR * 0.9) wantHaltToShoot = true;
          if (u.reload === 0 && aimed && !needAmmo) {
            order.fire = true;
          }
        }
      } else if (memory.size > 0 && spec.gun?.mode === "direct") {
        // Pre-aim turret toward most recently seen enemy
        let recent = null;
        for (const m of memory.values()) {
          if (!recent || m.tick > recent.tick) recent = m;
        }
        if (recent) order.aimAt = [Math.round(recent.x), Math.round(recent.y)];
      }

      // Movement
      if (o.canMove) {
        const dodge = dodgeIncomingHeading(u, o.incoming);
        if (dodge !== null) {
          Object.assign(order, computeGroundDrive(u, spec, dodge, false));
        } else if (needAmmo) {
          const dSpawn = dist(u.x, u.y, spawnPos[0], spawnPos[1]);
          if (dSpawn > FP * 2.2) {
            const want = fieldHeading(spawnField, u.x, u.y, spawnPos);
            Object.assign(order, computeGroundDrive(u, spec, want, false));
          } else {
            order.throttle = 0;
          }
        } else if (wantHaltToShoot) {
          // Halt & steady hull for 0-deg moveDispersion! Angle MBT front armor toward enemy!
          order.throttle = 0;
          if (isMbt && target) {
            const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
            if (Math.abs(faceDiff) > 420 && u.reload > 1) {
              order.steer = clamp(Math.round((faceDiff / spec.turnRate) * FP), -FP, FP);
            }
          }
        } else {
          // Objective capture & tactical positioning via precomputed 4-connected BFS
          const objIdx = pickObjectiveIndex(o, u, u.kind);
          if (objIdx >= 0) {
            const obj = o.objectives[objIdx];
            const dObj = dist(u.x, u.y, obj.x, obj.y);

            // Prevent spawn traffic jam on ticks 0..50: scout moves first, MBT yields slightly if blocked
            if (isScout && target && target.kind === "drone" && targetDist > maxR * 0.85 && targetDist < maxR * 1.4) {
              // Chase down enemy spotter drone
              const want = angleTo(u.x, u.y, target.x, target.y);
              Object.assign(order, computeGroundDrive(u, spec, want, false));
            } else if (dObj <= Math.max(FP * 2.2, obj.radius * 0.65)) {
              // Inside objective: hold position and face front armor toward enemy / centre
              order.throttle = 0;
              if (target) {
                const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
                if (Math.abs(faceDiff) > 350) {
                  order.steer = clamp(Math.round((faceDiff / spec.turnRate) * FP), -FP, FP);
                }
              }
            } else {
              const want = fieldHeading(objFields[objIdx], u.x, u.y, [obj.x, obj.y]);
              Object.assign(order, computeGroundDrive(u, spec, want, false));
            }
          } else if (target) {
            const want = angleTo(u.x, u.y, target.x, target.y);
            Object.assign(order, computeGroundDrive(u, spec, want, false));
          }
        }
      }

      units.push(order);
    }

    // Concise spectator status note every ~200 ticks
    let say;
    if (o.tick === 60 || (o.tick - lastSayTick >= 240 && aliveContacts.length > 0)) {
      lastSayTick = o.tick;
      const modeTxt = o.tick < (rules.centreOpensAt || 0) ? "flanks + recon" : "centre push";
      say = `Iron Vanguard (${map.family || "nature"}): ${modeTxt}, ${aliveContacts.length} contact(s)`;
    }

    return say ? { units, say } : { units };
  },
};
