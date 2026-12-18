import * as THREE from 'three/webgpu';
import {
  fog,
  uniform,
  positionView,
  positionWorld,
  length,
  exp,
  max,
  float,
  vec3,
  vec4,
  instanceIndex,
  hash,
  time,
  mod,
  varying,
  dot,
  normalize,
  smoothstep,
  uv,
  sin,
  Fn,
} from 'three/tsl';
import type { Flashlight } from './Flashlight';

/**
 * Exponential distance fog that thickens towards the floor (height fog).
 * Implemented as scene.fogNode so every material receives it.
 */
export class HeightFog {
  readonly u = {
    color: uniform(new THREE.Color(0.006, 0.0065, 0.008)),
    density: uniform(0.11),
    floorY: uniform(0.0),
    falloff: uniform(0.55),
    max: uniform(0.97),
  };

  apply(scene: THREE.Scene) {
    const u = this.u;
    const dist = length(positionView);
    const heightK = exp(max(positionWorld.y.sub(u.floorY), 0).mul(u.falloff).negate());
    const factor = float(1)
      .sub(exp(dist.mul(u.density).mul(heightK.mul(0.6).add(0.4)).negate()))
      .min(u.max);
    scene.fogNode = fog(u.color, factor);
  }
}

/**
 * GPU-only dust motes: positions are a hash of the instance index wrapped in a
 * box that follows the camera, so no CPU work or storage buffers are needed
 * (works on WebGPU and the WebGL2 fallback). Motes are only visible where the
 * flashlight beam hits them.
 */
export class DustMotes {
  readonly sprite: THREE.Sprite;
  private camPos = uniform(new THREE.Vector3());
  readonly box = 7;

  constructor(count: number, flashlight: Flashlight) {
    const mat = new THREE.SpriteNodeMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    mat.fog = false;
    const B = float(this.box);
    const fi = instanceIndex.toFloat();
    const seed = vec3(hash(fi), hash(fi.add(1371.3)), hash(fi.add(7123.7)));
    const drift = vec3(
      sin(time.mul(0.11).add(seed.y.mul(40))).mul(0.05),
      sin(time.mul(0.07).add(seed.z.mul(30))).mul(0.03).sub(0.012),
      sin(time.mul(0.09).add(seed.x.mul(50))).mul(0.05),
    );
    const wander = vec3(
      sin(time.mul(0.3).add(seed.x.mul(91))),
      sin(time.mul(0.23).add(seed.y.mul(77))),
      sin(time.mul(0.27).add(seed.z.mul(63))),
    ).mul(0.06);
    // world-stable lattice wrapped around the camera
    const raw = seed.mul(B).add(drift.mul(time)).add(wander);
    const local = mod(raw.sub(this.camPos), B).sub(B.mul(0.5));
    mat.positionNode = local;
    const size = hash(fi.add(91.1)).mul(0.012).add(0.004);
    mat.scaleNode = vec3(size, size, 1) as any;

    const worldP = varying(local.add(this.camPos));
    const f = flashlight.u;
    mat.colorNode = Fn(() => {
      const toP = worldP.sub(f.pos);
      const d = length(toP);
      const cosA = dot(normalize(toP), f.dir);
      const cone = smoothstep(f.cosOuter, f.cosOuter.add(0.08), cosA);
      const atten = float(1).div(d.mul(d).add(0.6));
      const near = smoothstep(0.6, 1.4, d); // avoid huge motes at the lens
      const shape = smoothstep(0.5, 0.0, length(uv().sub(0.5)));
      const twinkle = sin(time.mul(hash(fi.add(3.3)).mul(3).add(0.5)).add(fi)).mul(0.35).add(0.75);
      const b = cone.mul(atten).mul(near).mul(shape).mul(twinkle).mul(f.power).mul(1.2);
      return vec4(vec3(1.0, 0.94, 0.85).mul(b), 1);
    })();

    this.sprite = new THREE.Sprite(mat);
    this.sprite.count = count;
    this.sprite.frustumCulled = false;
    this.sprite.renderOrder = 11;
  }

  update(camera: THREE.Camera) {
    this.camPos.value.copy(camera.position);
    // the sprite object rides with the camera; positionNode is relative to it
    this.sprite.position.copy(camera.position);
    this.sprite.updateMatrixWorld();
  }

  setCount(n: number) {
    this.sprite.count = n;
  }
}
