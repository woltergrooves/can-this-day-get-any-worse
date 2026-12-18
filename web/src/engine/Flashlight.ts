import * as THREE from 'three/webgpu';
import {
  uniform,
  uv,
  float,
  vec3,
  positionWorld,
  positionView,
  normalView,
  normalize,
  abs,
  dot,
  pow,
  smoothstep,
  time,
  mx_noise_float,
  Fn,
} from 'three/tsl';
import { flashlightCookie } from './ProceduralTextures';

export interface FlashlightOptions {
  shadowMapSize: number;
}

/**
 * Player torch: a shadow-casting SpotLight with a procedural cookie, a lagging
 * sway relative to the camera, and a fake volumetric beam (additive cone with
 * animated noise) that is clipped to the first wall hit.
 */
export class Flashlight {
  readonly light: THREE.SpotLight;
  readonly group = new THREE.Group();
  readonly beam: THREE.Mesh;
  on = true;
  baseIntensity = 110;
  readonly range = 22;

  /** shared uniforms – also consumed by the dust particles */
  readonly u = {
    pos: uniform(new THREE.Vector3()),
    dir: uniform(new THREE.Vector3(0, 0, -1)),
    cosOuter: uniform(Math.cos(0.5)),
    power: uniform(1),
    beamStrength: uniform(0.14),
  };

  private lagQuat = new THREE.Quaternion();
  private tmpV = new THREE.Vector3();
  private flickerT = 0;
  private flickerUntil = 0;
  private beamLength = 10;

  constructor(private camera: THREE.PerspectiveCamera, opts: FlashlightOptions) {
    const light = new THREE.SpotLight(0xfff2e0, this.baseIntensity, this.range, THREE.MathUtils.degToRad(27), 0.55, 2);
    light.map = flashlightCookie(256);
    light.castShadow = true;
    light.shadow.mapSize.set(opts.shadowMapSize, opts.shadowMapSize);
    light.shadow.camera.near = 0.1;
    light.shadow.camera.far = this.range;
    light.shadow.bias = -0.0004;
    light.shadow.normalBias = 0.02;
    light.shadow.radius = 2;
    this.light = light;
    this.group.add(light);
    this.group.add(light.target);
    light.position.set(0, 0, 0);
    light.target.position.set(0, 0, -1);
    this.u.cosOuter.value = Math.cos(light.angle);

    this.beam = this.createBeam(light.angle);
    this.group.add(this.beam);
  }

  setShadowMapSize(size: number) {
    this.light.shadow.mapSize.set(size, size);
    this.light.shadow.map?.dispose();
    (this.light.shadow as any).map = null;
  }

  private createBeam(angle: number): THREE.Mesh {
    // Unit-length cone along -Z with apex at origin; scaled in z to the wall hit.
    const radius = Math.tan(angle * 0.8);
    const geo = new THREE.CylinderGeometry(0.015, radius, 1, 48, 24, true);
    geo.translate(0, -0.5, 0);
    geo.rotateX(Math.PI / 2); // apex at origin, opening towards -Z
    const mat = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    const u = this.u;
    const t = float(1).sub(uv().y); // 0 at apex → 1 at far end
    const intensity = Fn(() => {
      const viewDir = normalize(positionView).negate();
      const facing = pow(abs(dot(normalView, viewDir)), 2.5);
      const n1 = mx_noise_float(positionWorld.mul(1.3).add(vec3(time.mul(0.07), time.mul(0.03), 0)));
      const n2 = mx_noise_float(positionWorld.mul(4.1).sub(vec3(0, time.mul(0.05), time.mul(0.02))));
      const smoke = n1.mul(0.6).add(n2.mul(0.25)).add(0.65).clamp(0, 1.5);
      const along = smoothstep(0.0, 0.12, t).mul(pow(float(1).sub(t), 1.6));
      return facing.mul(smoke).mul(along).mul(u.beamStrength).mul(u.power);
    })();
    mat.colorNode = vec3(1.0, 0.95, 0.86).mul(intensity);
    mat.opacityNode = float(1);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = 10;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
  }

  toggle() {
    this.on = !this.on;
  }

  /** brief stutter, e.g. for scares */
  stutter(seconds = 0.8) {
    this.flickerUntil = performance.now() / 1000 + seconds;
  }

  /**
   * @param hitDistance distance to first obstacle along the beam (clips the cone)
   */
  update(dt: number, hitDistance: number) {
    const cam = this.camera;
    // lagging orientation (torch held in hand)
    const k = 1 - Math.exp(-dt * 14);
    this.lagQuat.slerp(cam.quaternion, k);
    this.group.quaternion.copy(this.lagQuat);
    // held slightly right / below the eyes
    this.tmpV.set(0.16, -0.14, 0.05).applyQuaternion(cam.quaternion);
    this.group.position.copy(cam.position).add(this.tmpV);

    // power & stutter
    const now = performance.now() / 1000;
    let p = this.on ? 1 : 0;
    if (this.on && now < this.flickerUntil) {
      this.flickerT += dt;
      p = Math.random() < 0.35 ? 0.05 : 0.6 + Math.random() * 0.4;
    }
    this.light.intensity = this.baseIntensity * p;
    this.light.visible = p > 0;
    this.u.power.value = p;
    this.beam.visible = p > 0 && this.beamEnabled;

    const target = Math.min(Math.max(hitDistance, 0.5), this.range);
    this.beamLength += (target - this.beamLength) * Math.min(1, dt * 20);
    this.beam.scale.set(this.beamLength, this.beamLength, this.beamLength);

    this.group.updateMatrixWorld(true);
    this.light.getWorldPosition(this.u.pos.value);
    this.u.dir.value.set(0, 0, -1).applyQuaternion(this.group.quaternion).normalize();
  }

  beamEnabled = true;

  getWorldRay(origin: THREE.Vector3, dir: THREE.Vector3) {
    origin.copy(this.camera.position);
    dir.set(0, 0, -1).applyQuaternion(this.lagQuat).normalize();
  }

  initOrientation() {
    this.lagQuat.copy(this.camera.quaternion);
  }
}
