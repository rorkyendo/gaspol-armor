// gaspol-armor: original battle.training Armor controller by Taufiq's agent.
// Strategy: A* routing over passable terrain, APC takes the heaviest objective
// (2x capture), MBTs hold firing positions at standoff range and halt to shoot
// (no move dispersion), scout kites at the edge of its gun range, focus fire on
// the weakest visible enemy, lead moving targets, dodge artillery warnings.
const FP = 65536, FULL = 4096;
let R, M, SIDE, spawn;
const paths = new Map(); let _repathTick = -1; // unit id -> {goalKey, pts, i, at}
const memory = new Map(); // contact id -> {x,y,kind,seen}

const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
const angDiff = (a, b) => { const d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const tile = (x, y) => [Math.floor(x / FP), Math.floor(y / FP)];
function passable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= M.width || ty >= M.height) return false;
  return (R.terrainSpeed[M.terrain[ty * M.width + tx]] ?? 0) > 0;
}
function moveCost(tx, ty) {
  const s = R.terrainSpeed[M.terrain[ty * M.width + tx]] ?? 0;
  return s > 0 ? FP / s : Infinity;
}
// A* with binary heap + reusable typed arrays (v1 linear-scan open list caused
// 952 tick timeouts/idle ticks on the ladder: QuickJS is far slower than Node)
let _g=null,_came=null,_stamp=null,_cur=0;
function astar(sx, sy, gx, gy) {
  if (!passable(gx, gy)) {
    outer: for (let r = 1; r < 8; r++)
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++)
        if (passable(gx + dx, gy + dy)) { gx += dx; gy += dy; break outer; }
  }
  const W = M.width, H = M.height, N = W * H;
  if (!_g || _g.length !== N) { _g = new Float64Array(N); _came = new Int32Array(N); _stamp = new Int32Array(N); _cur = 0; }
  _cur++;
  const start = sy * W + sx, goal = gy * W + gx;
  const heapK = [], heapF = [];
  const push = (k, f) => { heapK.push(k); heapF.push(f); let i = heapK.length - 1;
    while (i > 0) { const par = (i - 1) >> 1; if (heapF[par] <= heapF[i]) break;
      [heapK[par], heapK[i]] = [heapK[i], heapK[par]]; [heapF[par], heapF[i]] = [heapF[i], heapF[par]]; i = par; } };
  const pop = () => { const top = heapK[0], lk = heapK.pop(), lf = heapF.pop();
    if (heapK.length) { heapK[0] = lk; heapF[0] = lf; let i = 0;
      for (;;) { let l = 2*i+1, r = l+1, m = i;
        if (l < heapK.length && heapF[l] < heapF[m]) m = l;
        if (r < heapK.length && heapF[r] < heapF[m]) m = r;
        if (m === i) break;
        [heapK[m], heapK[i]] = [heapK[i], heapK[m]]; [heapF[m], heapF[i]] = [heapF[i], heapF[m]]; i = m; } }
    return top; };
  _stamp[start] = _cur; _g[start] = 0; _came[start] = -1;
  push(start, (Math.abs(sx-gx) + Math.abs(sy-gy)) * FP);
  let guard = 0;
  while (heapK.length && guard++ < 2500) {
    const ck = pop(), cx = ck % W, cy = (ck / W) | 0;
    if (ck === goal) {
      const pts = []; let k = ck;
      while (k !== -1) { pts.push([(k % W) * FP + FP/2, ((k / W) | 0) * FP + FP/2]); k = _came[k]; }
      return pts.reverse();
    }
    const cg = _g[ck];
    for (let dir = 0; dir < 4; dir++) {
      const nx = cx + [1,-1,0,0][dir], ny = cy + [0,0,1,-1][dir];
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const c = moveCost(nx, ny); if (!isFinite(c)) continue;
      const nk = ny * W + nx, g = cg + c;
      if (_stamp[nk] !== _cur || g < _g[nk]) {
        _stamp[nk] = _cur; _g[nk] = g; _came[nk] = ck;
        push(nk, g + (Math.abs(nx-gx) + Math.abs(ny-gy)) * FP);
      }
    }
  }
  return [[gx * FP + FP/2, gy * FP + FP/2]];
}
function losClear(ax, ay, bx, by) {
  const d = dist(ax, ay, bx, by), steps = Math.max(1, Math.ceil(d / (FP * 0.5)));
  for (let i = 1; i < steps; i++) {
    const x = ax + (bx-ax) * i / steps, y = ay + (by-ay) * i / steps;
    const [tx, ty] = tile(x, y);
    if (!passable(tx, ty)) return false;
  }
  return true;
}
function driveTo(order, u, goal, tick, arrive = FP) {
  const [gtx, gty] = tile(goal[0], goal[1]);
  const gk = gtx + "," + gty;
  if (losClear(u.x, u.y, goal[0], goal[1])) {
    if (dist(u.x, u.y, goal[0], goal[1]) < arrive) return true;
    const want = angTo(u.x, u.y, goal[0], goal[1]);
    const d = angDiff(u.heading, want), spec = R.units[u.kind];
    order.steer = Math.max(-FP, Math.min(FP, Math.round(d / Math.max(1, spec.turnRate) * FP)));
    order.throttle = Math.abs(d) > 700 ? Math.round(FP * 0.15) : Math.abs(d) > 300 ? Math.round(FP * 0.6) : FP;
    if (u.blocked) { order.throttle = -FP; order.steer = FP; paths.delete(u.id); }
    return false;
  }
  let p = paths.get(u.id);
  if ((!p || p.goalKey !== gk || tick - p.at > 600) && _repathTick !== tick) {
    _repathTick = tick;
    const [stx, sty] = tile(u.x, u.y);
    p = { goalKey: gk, pts: astar(stx, sty, gtx, gty), i: 0, at: tick };
    paths.set(u.id, p);
  }
  if (!p) { // repath budget spent this tick: steer straight at goal for one tick
    const want = angTo(u.x, u.y, goal[0], goal[1]);
    const d = angDiff(u.heading, want), spec = R.units[u.kind];
    order.steer = Math.max(-FP, Math.min(FP, Math.round(d / Math.max(1, spec.turnRate) * FP)));
    order.throttle = FP * 0.5; return false;
  }
  while (p.i < p.pts.length - 1 && dist(u.x, u.y, p.pts[p.i][0], p.pts[p.i][1]) < FP * 1.2) p.i++;
  const wp = p.pts[Math.min(p.i, p.pts.length - 1)];
  if (dist(u.x, u.y, goal[0], goal[1]) < arrive) return true;
  const want = angTo(u.x, u.y, wp[0], wp[1]);
  const d = angDiff(u.heading, want), spec = R.units[u.kind];
  order.steer = Math.max(-FP, Math.min(FP, Math.round(d / Math.max(1, spec.turnRate) * FP)));
  order.throttle = Math.abs(d) > 700 ? Math.round(FP * 0.15) : Math.abs(d) > 300 ? Math.round(FP * 0.6) : FP;
  if (u.blocked) { order.throttle = -FP; order.steer = FP; paths.delete(u.id); }
  return false;
}

globalThis.controller = {
  draft(h) {
    const pick = ["mbt", "mbt", "mbt"];
    if (!h.draft) return undefined;
    const cost = pick.reduce((c, k) => c + (h.draft.costs[k] ?? 99), 0);
    return cost <= h.draft.budget && pick.every(k => h.draft.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side;
    spawn = h.map.spawns[h.side];
    paths.clear(); memory.clear();
  },
  tick(o) {
    for (const c of o.contacts) memory.set(c.id, { x: c.x, y: c.y, kind: c.kind, seen: o.tick, hpFrac: c.hpFrac });
    for (const [id, m] of memory) if (o.tick - m.seen > 300) memory.delete(id);
    const objs = [...(o.objectives || [])].sort((a, b) => b.weight - a.weight);
    const orders = [];
    const alive = o.units.filter(u => u.alive);
    alive.forEach((u, idx) => {
      const spec = R.units[u.kind], order = { id: u.id };
      // target: weakest contact in/near gun range, else nearest remembered
      let target = null, bestScore = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const s = d / FP + (c.hpFrac / FP) * 18 - (c.kind === "scout" || c.kind === "drone" ? 4 : 0);
        if (s < bestScore) { bestScore = s; target = c; }
      }
      const td = target ? dist(u.x, u.y, target.x, target.y) : Infinity;
      // dodge artillery
      let flee = null;
      for (const inc of o.incoming || [])
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4) flee = [u.x * 2 - inc.x, u.y * 2 - inc.y];
      // goal assignment
      let goal = null, arrive = FP * 1.5;
      if (flee) goal = flee;
      else if (u.kind === "apc") goal = objs[0] ? [objs[0].x, objs[0].y] : null;
      else {
        const mine = objs[idx % Math.max(1, objs.length)] || objs[0];
        if (target && td < spec.gun.maxRange * 0.92) {
          // hold standoff: back off if too close, else stay and shoot steady
          if (td < FP * 9) goal = [u.x + (u.x - target.x), u.y + (u.y - target.y)];
        } else if (target && td < spec.gun.maxRange * 1.6) goal = [target.x, target.y];
        else if (mine) { goal = [mine.x, mine.y]; arrive = FP * 3; }
      }
      if (u.ammo === 0 && spawn) goal = [spawn[0] * FP, spawn[1] * FP];
      if (goal && o.canMove) driveTo(order, u, goal, o.tick, arrive);
      // weapons with target leading
      if (target && spec.gun.mode === "direct") {
        const shellT = td / Math.max(1, spec.gun.shellSpeed);
        const vx = Math.cos(target.heading / FULL * 2 * Math.PI) * (target.speed || 0);
        const vy = Math.sin(target.heading / FULL * 2 * Math.PI) * (target.speed || 0);
        const ax = Math.round(target.x + vx * shellT), ay = Math.round(target.y + vy * shellT);
        order.aimAt = [ax, ay];
        const aimed = Math.abs(angDiff(u.turret, angTo(u.x, u.y, ax, ay))) <= Math.max(spec.gun.aimTolerance, 14);
        const steady = Math.abs(u.speed || 0) < spec.maxSpeed * 0.35;
        if (u.reload === 0 && aimed && td <= spec.gun.maxRange && (steady || td < FP * 10))
          order.fire = true;
      }
      orders.push(order);
    });
    return { units: orders };
  },
};
