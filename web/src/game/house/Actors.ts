import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

const BASE = import.meta.env.BASE_URL + 'assets/';

/**
 * A scripted character (the man). Loads `<name>.opt.glb` / `<name>.glb`
 * (origin at the feet, facing +Z, metres) and falls back to a greybox
 * figure. Plays the first animation clip (idle) if present.
 */
export class Actor {
  readonly root = new THREE.Group();
  private mixer: THREE.AnimationMixer | null = null;
  private walk: { from: THREE.Vector3; to: THREE.Vector3; t: number; dur: number; resolve: () => void } | null = null;
  headHeight = 1.78;
  /** turn head/body towards this point every frame (null = keep orientation) */
  lookTarget: THREE.Vector3 | null = null;
  private head: THREE.Object3D | null = null;
  private headBone: THREE.Bone | null = null;
  private headRest: THREE.Quaternion | null = null;
  private headWeight = 0;
  private _q = new THREE.Quaternion();
  private _q2 = new THREE.Quaternion();
  private _v = new THREE.Vector3();
  private _v2 = new THREE.Vector3();

  constructor(readonly name: string) {
    this.root.name = `Actor_${name}`;
    this.root.visible = false;
  }

  async load(variant: 'casual' | 'suit'): Promise<this> {
    for (const file of [`man_${variant}.opt.glb`, `man_${variant}.glb`]) {
      try {
        const res = await fetch(BASE + file, { cache: 'no-cache' });
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        if (new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== 'glTF') continue;
        const loader = new GLTFLoader();
        loader.setMeshoptDecoder(MeshoptDecoder);
        const gltf = await loader.parseAsync(buf, BASE);
        gltf.scene.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh) {
            m.castShadow = true;
            m.receiveShadow = true;
          }
          // mixamorig:Head (GLTFLoader strips the colon) – not HeadTop_End
          if (/head$/i.test(o.name) && !this.head) {
            this.head = o;
            this.headBone = (o as THREE.Bone).isBone ? (o as THREE.Bone) : null;
          }
        });
        this.root.add(gltf.scene);
        if (gltf.animations.length) {
          this.mixer = new THREE.AnimationMixer(gltf.scene);
          this.mixer.clipAction(gltf.animations[0]).play();
        }
        const box = new THREE.Box3().setFromObject(gltf.scene);
        this.headHeight = box.max.y - 0.12;
        return this;
      } catch (e) {
        console.warn(`[actor] ${file}`, e);
      }
    }
    this.buildGreybox(variant);
    return this;
  }

  /** tall, thin, slightly-wrong proportions; very dark so he reads as a silhouette */
  private buildGreybox(variant: 'casual' | 'suit') {
    const suit = variant === 'suit';
    const cloth = new THREE.MeshStandardMaterial({ color: suit ? 0x0b0b0d : 0x23241f, roughness: suit ? 0.55 : 0.95 });
    const skin = new THREE.MeshStandardMaterial({ color: 0x8f7a6a, roughness: 0.6 });
    const shirt = new THREE.MeshStandardMaterial({ color: 0xd8d6d0, roughness: 0.7 });
    const add = (geo: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number, rx = 0, rz = 0) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.rotation.set(rx, 0, rz);
      m.castShadow = true;
      m.receiveShadow = true;
      this.root.add(m);
      return m;
    };
    const cap = (r: number, l: number) => new THREE.CapsuleGeometry(r, l, 6, 14);
    // legs
    add(cap(0.075, 0.82), cloth, -0.1, 0.48, 0);
    add(cap(0.075, 0.82), cloth, 0.1, 0.48, 0);
    // torso (long)
    const torso = add(cap(0.19, 0.55), cloth, 0, 1.3, 0);
    torso.scale.set(1, 1, 0.62);
    if (suit) {
      const v = add(new THREE.PlaneGeometry(0.1, 0.32), shirt, 0, 1.5, 0.125);
      v.rotation.x = -0.05;
      add(new THREE.BoxGeometry(0.035, 0.28, 0.01), cloth, 0, 1.47, 0.132);
    }
    // arms hanging too low
    add(cap(0.055, 0.78), cloth, -0.26, 1.13, 0, 0, 0.05);
    add(cap(0.055, 0.78), cloth, 0.26, 1.13, 0, 0, -0.05);
    add(new THREE.SphereGeometry(0.055, 10, 8), skin, -0.29, 0.66, 0.01);
    add(new THREE.SphereGeometry(0.055, 10, 8), skin, 0.29, 0.66, 0.01);
    // neck + head
    add(cap(0.05, 0.08), skin, 0, 1.73, 0);
    const head = add(new THREE.SphereGeometry(0.115, 24, 18), skin, 0, 1.88, 0.01);
    head.scale.set(0.9, 1.18, 1);
    this.head = head;
    // eyes: tiny, slightly reflective, so the torch/porch light catches them
    const eyeMat = new THREE.MeshStandardMaterial({ color: 0x050505, roughness: 0.05, emissive: 0x200000, emissiveIntensity: 0.4 });
    add(new THREE.SphereGeometry(0.014, 10, 8), eyeMat, -0.04, 1.9, 0.105);
    add(new THREE.SphereGeometry(0.014, 10, 8), eyeMat, 0.04, 1.9, 0.105);
    const hair = new THREE.MeshStandardMaterial({ color: 0x0c0b0a, roughness: 0.8 });
    const h = add(new THREE.SphereGeometry(0.118, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.45), hair, 0, 1.91, -0.005);
    h.scale.set(0.92, 1.1, 1.02);
    this.headHeight = 1.88;
  }

  placeAt(node: THREE.Object3D) {
    node.updateWorldMatrix(true, false);
    node.getWorldPosition(this.root.position);
    const q = node.getWorldQuaternion(new THREE.Quaternion());
    this.root.rotation.set(0, new THREE.Euler().setFromQuaternion(q, 'YXZ').y, 0);
  }

  show(v = true) {
    this.root.visible = v;
  }

  /** world position of the eyes (look-at targets) */
  eyes(out = new THREE.Vector3()) {
    return out.copy(this.root.position).add(new THREE.Vector3(0, this.headHeight, 0));
  }

  /** stiff, unhurried walk to a world position (feet) */
  walkTo(to: THREE.Vector3, speed = 0.9): Promise<void> {
    return new Promise((resolve) => {
      const from = this.root.position.clone();
      const dur = Math.max(0.1, from.distanceTo(to) / speed);
      this.walk = { from, to: to.clone(), t: 0, dur, resolve };
      const dir = to.clone().sub(from);
      this.root.rotation.y = Math.atan2(dir.x, dir.z);
    });
  }

  /** turn only the head bone towards lookTarget (rigged models): slow, then fixed */
  private stare(dt: number) {
    const head = this.headBone!;
    const parent = head.parent!;
    if (!this.headRest) this.headRest = head.quaternion.clone();
    this.headWeight = Math.min(1, this.headWeight + dt * 0.35);
    parent.updateWorldMatrix(true, false);
    const parentQ = parent.getWorldQuaternion(this._q);
    const restWorld = this._q2.copy(parentQ).multiply(this.headRest);
    head.getWorldPosition(this._v);
    const dir = this._v2.copy(this.lookTarget!).sub(this._v).normalize();
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(this.root.quaternion);
    // clamp to what a neck can do (~75°)
    const ang = fwd.angleTo(dir);
    const maxA = 1.3;
    if (ang > maxA) dir.lerpVectors(fwd, dir, maxA / ang).normalize();
    const delta = new THREE.Quaternion().setFromUnitVectors(fwd, dir);
    delta.slerp(new THREE.Quaternion(), 1 - this.headWeight * this.headWeight * (3 - 2 * this.headWeight));
    const world = delta.multiply(restWorld);
    head.quaternion.copy(parentQ.invert().multiply(world));
  }

  update(dt: number) {
    this.mixer?.update(dt);
    if (this.walk) {
      const w = this.walk;
      w.t += dt;
      const k = Math.min(1, w.t / w.dur);
      this.root.position.lerpVectors(w.from, w.to, k);
      this.root.position.y += Math.abs(Math.sin(w.t * 5.5)) * 0.03;
      if (k >= 1) {
        this.walk = null;
        w.resolve();
      }
    } else if (this.lookTarget && this.root.visible && this.headBone) {
      this.stare(dt);
    } else if (this.lookTarget && this.root.visible) {
      const d = this.lookTarget.clone().sub(this.root.position);
      const want = Math.atan2(d.x, d.z);
      let diff = want - this.root.rotation.y;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      this.root.rotation.y += diff * Math.min(1, dt * 0.8); // slow, deliberate turn
    }
  }
}
