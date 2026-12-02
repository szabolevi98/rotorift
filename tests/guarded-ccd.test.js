import test from "node:test";
import assert from "node:assert/strict";
import RAPIER from "@dimforge/rapier3d-compat";
import { readFile } from "node:fs/promises";
import { DronePhysics, guardedCcdGate } from "../shared/physics/drone.js";
await RAPIER.init();
const load = id => readFile(new URL(`../data/drones/${id}.json`, import.meta.url)).then(JSON.parse);
const neutral = { roll: 0, pitch: 0, yaw: 0, throttle: 0 };

// A sloped, irregular ground mesh like the baked map surfaces.
function groundMesh(world) {
  const vertices = [], indices = [], n = 24, size = 0.5;
  for (let z = 0; z <= n; z++) for (let x = 0; x <= n; x++)
    vertices.push((x - n / 2) * size, Math.sin(x * 0.7) * 0.03 + z * 0.004, (z - n / 2) * size);
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    const a = z * (n + 1) + x, b = a + 1, c = a + n + 1, d = c + 1;
    indices.push(a, c, b, b, c, d);
  }
  return world.createCollider(RAPIER.ColliderDesc.trimesh(new Float32Array(vertices), new Uint32Array(indices)));
}

test("only guarded whoops get the CCD gate", async () => {
  for (const id of ["rift-65", "rift-75", "rift-c3"]) {
    const gate = guardedCcdGate(await load(id), true);
    assert.ok(gate.reachM > 0.04 && gate.reachM < 0.2, id);
    assert.ok(gate.hardMotionM < gate.softPredictionM, "hard CCD returns before soft prediction runs out");
  }
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  try {
    const x5 = new DronePhysics(RAPIER, world, await load("rift-x5"), [0, 2, 0], { updateSceneQueries: false });
    assert.equal(x5.ccdGate, null);
    x5.step(neutral);
    assert.equal(x5.body.isCcdEnabled(), true, "unguarded aircraft keep plain hard CCD");
  } finally { world.free(); }
});

for (const id of ["rift-65", "rift-75", "rift-c3"]) test(`${id}: spinning on ground uses soft CCD and never sinks through the mesh`, async () => {
  const config = await load(id), world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  try {
    groundMesh(world);
    const drone = new DronePhysics(RAPIER, world, config, [0, 1, 0], { updateSceneQueries: false });
    // Motors off: the spin below is imposed, not commanded through Air Mode.
    drone.step(neutral);
    assert.equal(drone.hardCcd, true, "free flight keeps exact CCD");
    // Slam into the mesh just below the hard-CCD speed, then keep it spinning.
    drone.body.setLinvel({ x: 2, y: -11, z: 1 }, true);
    let soft = 0, lowest = Infinity;
    for (let i = 0; i < 480; i++) {
      drone.body.setAngvel({ x: 0, y: 14, z: 0 }, true);
      drone.step(neutral);
      if (!drone.hardCcd) soft++;
      const p = drone.pose.p;
      lowest = Math.min(lowest, p[1] - (Math.sin((p[0] / 0.5 + 12) * 0.7) * 0.03 + (p[2] / 0.5 + 12) * 0.004));
    }
    assert.ok(soft > 300, `sustained ground contact should run on soft CCD (${soft}/480)`);
    assert.ok(lowest > -0.005, `aircraft centre must stay above the ground surface (${lowest.toFixed(4)} m)`);
  } finally { world.free(); }
});

test("a free-flight arrival at a box obstacle still uses hard CCD", async () => {
  const config = await load("rift-75"), world = new RAPIER.World({ x: 0, y: 0, z: 0 });
  try {
    const drone = new DronePhysics(RAPIER, world, config, [0, 1, 0], { updateSceneQueries: false });
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.05, 0.05, 0.05).setTranslation(0.4, 1, 0));
    drone.body.setLinvel({ x: 3, y: 0, z: 0 }, true);
    const modes = [];
    for (let i = 0; i < 40; i++) { drone.step(neutral); modes.push(drone.hardCcd); }
    assert.ok(drone.pose.p[0] < 0.4, "the whoop must not pass through the box");
    assert.ok(modes.slice(0, 10).every(Boolean), "approach is guarded by hard CCD");
  } finally { world.free(); }
});
