import { actualRate, defaultRates } from "./rates.js";
import { rotate, inverse, array, vector, clamp, length } from "./math.js";
import { motorThrustLimit, throttleToThrust } from "./propulsion.js";
import { FlightEffects } from "./flight-effects.js";
import { addAircraftColliders } from "./aircraft-colliders.js";
import { propellerCollisionRadius } from "./propellers.js";
import { turtleThrust } from './turtle.js';
import { PHYSICS_DT } from './time-step.js';
import { stepPhysicsWorld } from './world-step.js';
export { PHYSICS_DT } from './time-step.js';
function mixThrust(mixer, demand, max, airmode = true) {
  const idle = airmode ? max * 0.012 : 0;
  const limits = (authority) => {
    const values = mixer.map(
      (row) =>
        row[0] * demand[0] +
        row
          .slice(1)
          .reduce((sum, v, j) => sum + v * demand[j + 1] * authority, 0),
    );
    return {
      values,
      low: Math.max(...values.map((v, i) => (idle - v) / mixer[i][0])),
      // Air Mode off may reduce collective at saturation, but never add it.
      // Clipping motors independently loses centre-of-mass compensation and
      // pitches an otherwise neutral drone backwards at full throttle.
      high: Math.min(airmode ? Infinity : 0, ...values.map((v, i) => (max - v) / mixer[i][0])),
    };
  };
  let result = limits(1);
  if (result.low > result.high) {
    let low = 0,
      high = 1;
    for (let i = 0; i < 16; i++) {
      const mid = (low + high) / 2,
        r = limits(mid);
      if (r.low <= r.high) low = mid;
      else high = mid;
    }
    result = limits(low);
  }
  const collective = clamp(0, result.low, result.high);
  return result.values.map((v, i) =>
    clamp(v + collective * mixer[i][0], idle, max),
  );
}
function invertMixer(rows) {
  const a = rows.map((r, i) => [
    ...r,
    ...rows.map((_, j) => (i === j ? 1 : 0)),
  ]);
  for (let i = 0; i < 4; i++) {
    const pivot = a.reduce(
      (p, r, j) => (j >= i && Math.abs(r[i]) > Math.abs(a[p][i]) ? j : p),
      i,
    );
    [a[i], a[pivot]] = [a[pivot], a[i]];
    if (Math.abs(a[i][i]) < 1e-10) throw Error("Invalid motor layout");
    const scale = a[i][i];
    a[i] = a[i].map((v) => v / scale);
    for (let j = 0; j < 4; j++)
      if (j !== i) {
        const factor = a[j][i];
        a[j] = a[j].map((v, k) => v - factor * a[i][k]);
      }
  }
  return a.map((r) => r.slice(4));
}
// Guarded whoops carry 48 thin guard segments. Rapier's hard (shape-cast) CCD
// treats every one of them as a separate swept shape, and while a spinning
// whoop scrapes or skims concrete and ground meshes a single 240 Hz step cost
// 10-30 ms; the missed steps then piled up into whole-second stalls.
// Predictive soft CCD covers ordinary flight motion against ground surfaces
// and during sustained contact at normal contact cost. Exact hard CCD stays
// for fast motion and for free-flight arrivals at nearby primitive obstacles,
// where soft prediction would let a thin pole slip between blade and guard.
export const GUARDED_SOFT_CCD_M = 0.1;
const GUARDED_CONTACT_DISTANCE_M = 0.005, GUARDED_CONTACT_HOLD_STEPS = 12;
const SURFACE_SHAPES = new Set([6, 7]); // Rapier ShapeType.TriMesh, HeightField
export function guardedCcdGate(config, guarded) {
  if (!guarded) return null;
  const com = config.centerOfMassM ?? [0, 0, 0], outer = config.propDiameterM / 2 * 1.15;
  const reachM = Math.max(...config.motors.map(m => Math.hypot(...m.positionM.map((v, i) => v - com[i])) + outer));
  return { softPredictionM: GUARDED_SOFT_CCD_M, hardMotionM: GUARDED_SOFT_CCD_M / 2, reachM };
}
export class DronePhysics {
  constructor(RAPIER, world, config, spawn, { updateSceneQueries = true, simulation } = {}) {
    this.world = world;
    this.config = config;
    this.updateSceneQueries = updateSceneQueries;
    this.rates = defaultRates();
    this.mode = "acro";
    this.armed = false;
    this.motorThrust = [0, 0, 0, 0];
    this.previousBodyRates = [0, 0, 0];
    this.angularAcceleration = [0, 0, 0];
    this.effects = new FlightEffects(config, simulation);
    this.mixer = invertMixer([
      config.motors.map(() => 1),
      config.motors.map((m) => -(m.positionM[2] - config.centerOfMassM[2])),
      config.motors.map((m) => m.positionM[0] - config.centerOfMassM[0]),
      config.motors.map((m) => m.direction * config.motor.yawTorquePerNewtonM),
    ]);
    if (this.mixer.some((row) => row[0] <= 0))
      throw Error("Centre of mass must lie inside the motor footprint");
    const desc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(...spawn)
      .setCanSleep(false)
      .setCcdEnabled(true)
      .setAdditionalMassProperties(
        config.massKg,
        vector(config.centerOfMassM),
        vector(config.inertiaKgM2),
        { x: 0, y: 0, z: 0, w: 1 },
      );
    this.body = world.createRigidBody(desc);
    Object.assign(this,addAircraftColliders(RAPIER,world,this.body,config));
    this.ccdGate = guardedCcdGate(config, this.guardColliders.length > 0);
    this.hardCcd = true;
    this.contactSteps = 0;
    this.nearPrimitive = false;
    this.nearSurface = false;
    this.ownColliders = [this.bodyCollider, ...this.frameColliders, ...this.propColliders, ...this.guardColliders];
    this.propRadii = [];
    this.reset(spawn);
  }
  reset(position) {
    this.crashed=false;this.crashReason=null;
    this.contactSteps=0;this.nearPrimitive=false;this.nearSurface=false;
    this.armed = false;
    this.turtleMode = false;
    this.motorThrust.fill(0);
    this.previousBodyRates.fill(0);
    this.previousContactVelocity = [0,0,0];
    this.angularAcceleration.fill(0);
    this.effects.reset();
    this.body.setTranslation(vector(position), true);
    this.body.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.body.resetForces(true);
    this.body.resetTorques(true);
  }
  setTurtleMode(enabled){
    if(this.armed||this.crashed)return false;
    this.turtleMode=enabled===true;this.motorThrust.fill(0);this.previousBodyRates.fill(0);this.angularAcceleration.fill(0);return true;
  }
  step(input, dt = PHYSICS_DT) {
    const b = this.body,
      c = this.config,
      q = b.rotation(),
      w = rotate(array(b.angvel()), inverse(q));
    this.effects.update(dt, this.armed, this.motorThrust.map(Math.abs), array(b.linvel()), q);
    b.resetForces(true);
    b.resetTorques(true);
    let desired = [
      -actualRate(input.pitch, this.rates.pitch),
      -actualRate(input.yaw, this.rates.yaw),
      -actualRate(input.roll, this.rates.roll),
    ].map((v) => (v * Math.PI) / 180);
    if (this.mode !== "acro") {
      const up = rotate([0, 1, 0], inverse(q)),
        limit = (c.controller.angleLimitDeg * Math.PI) / 180;
      const level = [
        c.controller.levelGain *
          (Math.atan2(up[2], up[1]) - input.pitch * limit),
        desired[1],
        c.controller.levelGain *
          (Math.atan2(-up[0], up[1]) - input.roll * limit),
      ];
      const blend =
        this.mode === "angle"
          ? 1
          : Math.max(
              0,
              1 - Math.max(Math.abs(input.roll), Math.abs(input.pitch)) / 0.75,
            );
      desired = desired.map((v, i) =>
        i === 1 ? v : v * (1 - blend) + level[i] * blend,
      );
    }
    const derivativeBlend = 1 - Math.exp(-dt / c.controller.derivativeFilterSeconds);
    const torques = desired.map((v, i) => {
      this.angularAcceleration[i] += ((w[i] - this.previousBodyRates[i]) / dt - this.angularAcceleration[i]) * derivativeBlend;
      this.previousBodyRates[i] = w[i];
      // Damping measured rate changes avoids the motor-lag overshoot of a
      // proportional-only controller. Stick changes still command full rates.
      return c.inertiaKgM2[i] * (c.controller.rateGain[i] * (v - w[i]) - c.controller.rateDamping[i] * this.angularAcceleration[i]);
    });
    const max = motorThrustLimit(c) * this.effects.powerFactor,
      base = throttleToThrust(Math.min(input.throttle, this.effects.throttleLimit), c) * this.effects.powerFactor;
    const airmode=this.effects.options.airmode;
    const authority=airmode?1:clamp(input.throttle/.1,0,1);
    const demand = [4 * base, torques[0]*authority, torques[2]*authority, torques[1]*authority],
      idle = airmode ? max * 0.012 : 0;
    // Preserve attitude authority when collective throttle reaches a motor limit.
    const targets = this.turtleMode?turtleThrust(c,input,q,max,w):mixThrust(this.mixer, demand, max,airmode);
    let totalThrust = 0;
    const motorTorque = [0, 0, 0];
    for (let i = 0; i < 4; i++) {
      const m = c.motors[i],
        r = m.positionM;
      const target = this.armed ? this.turtleMode?targets[i]:clamp(targets[i], idle, max) : 0;
      const tau =
        Math.abs(target) > Math.abs(this.motorThrust[i])
          ? c.motor.riseSeconds
          : c.motor.fallSeconds;
      this.motorThrust[i] +=
        (target - this.motorThrust[i]) * (1 - Math.exp(-dt / tau));
      const thrust = (this.turtleMode&&!this.armed?0:this.motorThrust[i]) * this.effects.motorEfficiency(i);
      totalThrust += thrust;
      // Compute r × F about the centre of mass in local coordinates. Using
      // world-space motor points loses precision to Rapier's float32 values
      // far from the origin, causing tinywhoop rate jitter at high throttle.
      // Sum before handing off to Rapier so balanced motors cancel precisely.
      motorTorque[0] -= (r[2] - c.centerOfMassM[2]) * thrust;
      motorTorque[1] += thrust * m.direction * c.motor.yawTorquePerNewtonM;
      motorTorque[2] += (r[0] - c.centerOfMassM[0]) * thrust;
      if(this.effects.options.propDamage){
        const imbalance=this.effects.propellers.imbalance(i), phase=this.effects.propellers.phase[i];
        const wobble=this.motorThrust[i]*c.propDiameterM*.025*imbalance;
        motorTorque[0]+=Math.sin(phase)*wobble;
        motorTorque[2]+=Math.cos(phase)*wobble;
      }
    }
    this.effects.propellers.advance(dt,this.motorThrust,max,c);
    b.addForce(vector(rotate([0, totalThrust, 0], q)), true);
    b.addTorque(vector(rotate(motorTorque, q)), true);
    const velocity = array(b.linvel()), wind = this.effects.wind(array(b.translation())),
      airVelocity = velocity.map((v, i) => v - wind[i]),
      drag = c.linearDrag + c.quadraticDrag * length(airVelocity);
    b.addForce(vector(airVelocity.map((v) => -v * drag)), true);
    b.addTorque(
      vector(
        rotate(
          w.map((v) => -v * c.angularDrag),
          q,
        ),
      ),
      true,
    );
    for(const [index,prop]of this.propColliders.entries()){
      const radius=propellerCollisionRadius(c,this.effects.propellers.blades[index]);
      if(this.propRadii[index]!==radius){prop.setShape(new prop.shape.constructor(.0015,radius));this.propRadii[index]=radius;}
    }
    if (this.ccdGate) {
      const v = b.linvel(), spin = b.angvel();
      const motion = (Math.hypot(v.x, v.y, v.z) + Math.hypot(spin.x, spin.y, spin.z) * this.ccdGate.reachM) * dt;
      const surfaceOnly = this.nearSurface && !this.nearPrimitive;
      const hard = motion > this.ccdGate.hardMotionM || (this.contactSteps === 0 && !surfaceOnly);
      if (hard !== this.hardCcd) {
        b.enableCcd(hard); b.setSoftCcdPrediction(hard ? 0 : this.ccdGate.softPredictionM); this.hardCcd = hard;
      }
    }
    stepPhysicsWorld(this.world,dt,this.updateSceneQueries);
    if (this.ccdGate) {
      const { touching, nearPrimitive, nearSurface } = this.surroundings();
      this.contactSteps = touching ? GUARDED_CONTACT_HOLD_STEPS : Math.max(0, this.contactSteps - 1);
      this.nearPrimitive = nearPrimitive; this.nearSurface = nearSurface;
    }
    if (this.effects.options.propDamage) {
      for (const [index, prop] of this.propColliders.entries()) {
        this.world.contactPairsWith(prop, other => {
          if (other.parent()?.handle === b.handle) return;
          this.world.contactPair(prop, other, (manifold,flipped) => {
            const n = manifold.normal(), normal = [n.x, n.y, n.z];
            const otherVelocity = other.parent()?.linvel() ?? { x: 0, y: 0, z: 0 };
            const contact=flipped?manifold.localContactPoint2(0):manifold.localContactPoint1(0);
            if(!contact)return;
            const contactOffset=[contact.x,contact.y,contact.z];
            const angular = rotate(w, q), offset = rotate(c.motors[index].positionM.map((v,i)=>v+contactOffset[i]-c.centerOfMassM[i]), q);
            const rotational = [angular[1] * offset[2] - angular[2] * offset[1], angular[2] * offset[0] - angular[0] * offset[2], angular[0] * offset[1] - angular[1] * offset[0]];
            const relative = velocity.map((v, i) => v + rotational[i] - [otherVelocity.x, otherVelocity.y, otherVelocity.z][i]);
            const previousRelative=this.previousContactVelocity.map((v,i)=>v+rotational[i]-[otherVelocity.x,otherVelocity.y,otherVelocity.z][i]);
            let impulse = 0;
            for (let i = 0; i < manifold.numContacts(); i++) impulse += manifold.contactImpulse(i);
            const rotorFraction=Math.sqrt(Math.abs(this.motorThrust[index])/Math.max(max,1e-9));
            const tangent=rotate([-contact.z,0,contact.x],q), radius=Math.hypot(contact.x,contact.z);
            const cutting=radius>c.propDiameterM*.15 ? Math.abs(tangent.reduce((sum,v,i)=>sum+v*normal[i],0))/radius * this.effects.propellers.tuning.maxTipSpeedMps * rotorFraction * .035 : 0;
            const speed=Math.max(Math.abs(relative.reduce((sum,v,i)=>sum+v*normal[i],0)),Math.abs(previousRelative.reduce((sum,v,i)=>sum+v*normal[i],0)),impulse/c.massKg,cutting);
            // CCD can stop motion before the manifold becomes available next
            // step. Retain that incoming velocity, but ignore speculative gaps.
            if(impulse>c.massKg*.01 || (manifold.contactDist(0)<=.0005 && speed>this.effects.propellers.tuning.bendSpeedMps))
              this.effects.impact(index,speed,Math.atan2(-contact.z,contact.x),rotorFraction>.05);
          });
        });
      }
    }
    this.previousContactVelocity=velocity;
  }
  // One pass over the narrow-phase pairs: actual contact, and whether any
  // nearby obstacle is a ground surface or a primitive (box, cylinder, aircraft).
  surroundings() {
    let touching = false, nearPrimitive = false, nearSurface = false;
    const surface = this.surfaceColliders ??= new Map();
    for (const collider of this.ownColliders) {
      this.world.contactPairsWith(collider, other => {
        if (touching && nearPrimitive) return;
        const parent = other.parent();
        if (parent?.handle === this.body.handle) return;
        let isSurface = surface.get(other.handle);
        if (isSurface === undefined) {
          isSurface = !parent && SURFACE_SHAPES.has(other.shapeType());
          if (!parent) surface.set(other.handle, isSurface);
        }
        if (isSurface) nearSurface = true; else nearPrimitive = true;
        if (!touching) this.world.contactPair(collider, other, manifold => {
          if (manifold.numContacts() > 0 && manifold.contactDist(0) < GUARDED_CONTACT_DISTANCE_M) touching = true;
        });
      });
      if (touching && nearPrimitive) break;
    }
    return { touching, nearPrimitive, nearSurface };
  }
  get pose() {
    return {
      p: array(this.body.translation()),
      q: this.body.rotation(),
      v: array(this.body.linvel()),
      w: array(this.body.angvel()),
    };
  }
  dispose() {
    this.world.removeRigidBody(this.body);
  }
}
