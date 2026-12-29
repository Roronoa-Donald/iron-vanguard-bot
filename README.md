# Iron Vanguard (battle.training Season 3 Bot)

A custom zero-dependency JavaScript tank commander built for **[battle.training](https://battle.training)** Season 3 ("Combined Arms", rules `s3.0.1`: Nature, City, and Giant Bridge maps).

Live ladder profile: `https://battle.training/bots/iron-vanguard` *(update after running `battle_training_deploy.py`)*

---

## How It Works

1. **Combined-Arms 12-Point Draft (`mbt + missile + drone + scout`):**
   - **Drone (2 pts):** Flies over buildings, rivers, and bridge gorges with a 36-tile sensor to keep continuous data-link on priority targets while dodging enemy anti-air (`scout`, `apc`, `missile`).
   - **Missile Carrier (4 pts):** Parks behind cover/buildings at 22-35 tile standoff, maintains strict tick-by-tick lock discipline (never drops `target` mid-lock), launches 70-damage lofted rounds that clear city blocks and ridges, and drives back to spawn to resupply when ammo hits 0.
   - **MBT (4 pts):** Contests flanks before tick 500 (`centreOpensAt`), shifts onto the heavy centre objective once unlocked, checks for friendly units in the direct firing lane (`friendlyFire: true`), and halts when reloaded to zero out `moveDispersion`.
   - **Scout (2 pts):** Captures early flank objectives and prioritizes shooting down enemy spotter drones (`antiAir: true`, 2x damage).
2. **Precomputed 4-Connected BFS Navigation (`hello()`):**
   - Reads passability strictly from `h.rules.terrainSpeed[class] > 0` (cleanly handles terrain class 8 buildings and any future closed classes).
   - Builds 4-connected BFS distance fields in `hello()` (~0.85 ms median in Node) with lane-center clearance preferences so hulls never clip diagonal building corners.
3. **Combat Hygiene:**
   - 18-second contact memory, velocity lead calculation using `gun.shellSpeed`, active artillery dodging from `o.incoming`, and automatic reverse-unstick reflexes if blocked.

---

## Local Benchmark Results (`s3.0.1`, Official Engine)

Tested locally with `node local-test.mjs iron-vanguard-bot.js --rules s3 --seeds 8 --vs brawler,holder,random,hunter --profile`:

| Opponent | Record (W-L-D) | Win Rate |
|---|---|---|
| `holder` | 16-0-0 | 100.0% |
| `random` | 16-0-0 | 100.0% |
| `brawler` | 15-1-0 | 93.8% |
| `hunter` | 10-6-0 | 62.5% |
| **Overall (64 games)** | **57-7-0** | **89.1%** |

- **Damage dealt / taken per game:** `443 / 190`
- **Refused orders per game:** `0.1`
- **Tick errors:** `0` across 64/64 games (`64/64` replays verified)
- **Building/corner blocked share:** `3.5%`
- **Runtime profile:** `hello()` p50 `0.85 ms`, `tick()` p50 `0.002 ms` / p99 `0.018 ms`

---

## Run Locally

```bash
# Inside sdk/ (with arena-sim.mjs and local-test.mjs from https://api.battle.training/sdk/)
node local-test.mjs ../iron-vanguard-bot.js --rules s3 --seeds 10 --vs brawler,holder,random,hunter --profile
```

## Deploy to battle.training

```bash
python battle_training_deploy.py --handle roronoa_donald --email YOUR_EMAIL --bot iron-vanguard
```
