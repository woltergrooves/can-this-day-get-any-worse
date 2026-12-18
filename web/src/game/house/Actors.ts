import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

const BASE = import.meta.env.BASE_URL + 'assets/';

type Gesture = { kind: 'wave' | 'nod'; t: number; dur: number };

/**
 * The man. Loads `man_<variant>.opt.glb` (mixamorig skeleton, origin at the
 * feet, facing +Z) with a greybox fallback.
 *
 * Rule: while he is visible nothing moves except his head (stare) and the
 * polite peephole gestures. Every change of place/pose is done by the
 * Director while he is not visible.
 *
 * Procedural bone animation works in world space relative to the bind pose
 * (delta · parentWorld · restLocal), so it does not depend on the rig's
 * local bone axes.
 */
export class Actor {
  readonly root = new THREE.Group();
  private walk: { from: THREE.Vector3; to: THREE.Vector3; t: number; dur: number; resolve: () => void } | null = null;
  headHeight = 1.78;
  /** stare target (usually the camera position) */
  lookTarget: THREE.Vector3 | null = null;
  /** 0..1 – how wrong the head behaves (over-rotation, slow tilt) */
  wrongness = 0;
  /** seconds the player has been looking at his face (set by the Director) */
  faceGaze = 0;
  private bones: Record<'head' | 'neck' | 'arm' | 'fore' | 'hand', THREE.Bone | null> = { head: null, neck: null, arm: null, fore: null, hand: null };
  private rest = new Map<THREE.Bone, THREE.Quaternion>();
  private bind = new Map<THREE.Bone, THREE.Quaternion>();
  private headWeight = 0;
  private overRot = 0;
  private tilt = 0;
  private gesture: Gesture | null = null;
  /** every mesh part with morph targets (Man_Body face, Man_Teeth, Man_Tongue) */
  private morphMeshes: THREE.Mesh[] = [];
  /** current / target morph weights by name: smile, smile_teeth, mouth_open_slight, eyes_wide */
  private morph = new Map<string, { v: number; target: number; speed: number }>();
  private mixer: THREE.AnimationMixer | null = null;
  private clips = new Map<string, THREE.AnimationAction>();
  private _q = new THREE.Quaternion();

  constructor(readonly name: string) {
    this.root.name = `Actor_${name}`;
    this.root.visible = false;
  }

  get rigged() {
    return !!this.bones.head;
  }

  /** true if the model has smile morph targets */
  get canSmile() {
    return this.morphMeshes.some((m) => 'smile' in m.morphTargetDictionary! || 'smile_teeth' in m.morphTargetDictionary!);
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
            m.frustumCulled = false; // skinned bounds are unreliable
            const mats = Array.isArray(m.material) ? m.material : [m.material];
            for (const mat of mats as THREE.MeshStandardMaterial[]) {
              if (/eye/i.test(m.name) || /eye/i.test(mat.name)) {
                // eyes catch light: glossy + a faint glint; the rest gets little ambient (face in shadow)
                mat.roughness = 0.03;
                mat.envMapIntensity = 3;
                if (mat.emissive) {
                  mat.emissive.setRGB(1, 1, 1);
                  mat.emissiveIntensity = 0.04;
                }
              } else {
                mat.envMapIntensity = 0.25;
              }
            }
            const dict = m.morphTargetDictionary;
            if (dict && Object.keys(dict).length) this.morphMeshes.push(m);
          }
          const b = o as THREE.Bone;
          if (!b.isBone) return;
          const n = o.name; // GLTFLoader strips ':' → mixamorigHead
          if (/head$/i.test(n)) this.bones.head = b;
          else if (/neck$/i.test(n)) this.bones.neck = b;
          else if (/rightarm$/i.test(n)) this.bones.arm = b;
          else if (/rightforearm$/i.test(n)) this.bones.fore = b;
          else if (/righthand$/i.test(n)) this.bones.hand = b;
        });
        for (const b of Object.values(this.bones)) if (b) {
          this.rest.set(b, b.quaternion.clone());
          this.bind.set(b, b.quaternion.clone());
        }
        this.root.add(gltf.scene);
        if (gltf.animations.length) {
          this.mixer = new THREE.AnimationMixer(gltf.scene);
          for (const clip of gltf.animations) this.clips.set(clip.name, this.mixer.clipAction(clip));
          const idle = this.clips.get('idle_breathe') ?? [...this.clips.values()][0];
          idle?.play();
          const wave = this.clips.get('wave');
          if (wave) {
            wave.setLoop(THREE.LoopOnce, 1);
            wave.clampWhenFinished = false;
          }
        }
        gltf.scene.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(gltf.scene);
        this.headHeight = box.max.y - 0.12;
        if (this.bones.head) this.headHeight = this.bones.head.getWorldPosition(new THREE.Vector3()).y + 0.08;
        return this;
      } catch (e) {
        console.warn(`[actor] ${file}`, e);
      }
    }
    this.buildGreybox(variant);
    return this;
  }

  private buildGreybox(variant: 'casual' | 'suit') {
    const suit = variant === 'suit';
    const cloth = new THREE.MeshStandardMaterial({ color: suit ? 0x0b0b0d : 0x23241f, roughness: suit ? 0.55 : 0.95, envMapIntensity: 0.25 });
    const skin = new THREE.MeshStandardMaterial({ color: 0x8f7a6a, roughness: 0.6, envMapIntensity: 0.25 });
    const add = (geo: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.castShadow = true;
      this.root.add(m);
      return m;
    };
    const cap = (r: number, l: number) => new THREE.CapsuleGeometry(r, l, 6, 14);
    add(cap(0.075, 0.82), cloth, -0.1, 0.48, 0);
    add(cap(0.075, 0.82), cloth, 0.1, 0.48, 0);
    add(cap(0.19, 0.55), cloth, 0, 1.3, 0).scale.set(1, 1, 0.62);
    add(cap(0.055, 0.78), cloth, -0.26, 1.13, 0);
    add(cap(0.055, 0.78), cloth, 0.26, 1.13, 0);
    add(new THREE.SphereGeometry(0.115, 24, 18), skin, 0, 1.88, 0.01).scale.set(0.9, 1.18, 1);
    const eyeMat = new THREE.MeshStandardMaterial({ color: 0x050505, roughness: 0.03, emissive: 0xffffff, emissiveIntensity: 0.04 });
    add(new THREE.SphereGeometry(0.014, 10, 8), eyeMat, -0.04, 1.9, 0.105);
    add(new THREE.SphereGeometry(0.014, 10, 8), eyeMat, 0.04, 1.9, 0.105);
    this.headHeight = 1.88;
  }

  show(v = true) {
    this.root.visible = v;
    if (!v) {
      this.gesture = null;
      for (const m of this.morph.values()) m.v = m.target = 0;
      this.headWeight = 0;
      this.overRot = 0;
      this.tilt = 0;
      this.faceGaze = 0;
    }
  }

  /** place feet at `pos`, body facing `faceTowards` (or yaw) – only while unseen */
  place(pos: THREE.Vector3, faceTowards?: THREE.Vector3 | null, yaw = 0) {
    this.walk = null;
    this.root.position.copy(pos);
    const y = faceTowards ? Math.atan2(faceTowards.x - pos.x, faceTowards.z - pos.z) : yaw;
    this.root.rotation.set(0, y, 0);
    this.headWeight = 0;
    this.overRot = 0;
    this.tilt = 0;
    this.root.updateMatrixWorld(true);
  }

  placeAt(node: THREE.Object3D) {
    node.updateWorldMatrix(true, false);
    const q = node.getWorldQuaternion(new THREE.Quaternion());
    this.place(node.getWorldPosition(new THREE.Vector3()), null, new THREE.Euler().setFromQuaternion(q, 'YXZ').y);
  }

  eyes(out = new THREE.Vector3()) {
    if (this.bones.head && this.root.visible) {
      this.bones.head.getWorldPosition(out);
      return out.add(new THREE.Vector3(0, 0.08, 0));
    }
    return out.copy(this.root.position).add(new THREE.Vector3(0, this.headHeight, 0));
  }

  /** sample points for visibility tests (head, chest, knees) */
  probePoints(): THREE.Vector3[] {
    const p = this.root.position;
    return [this.eyes(), p.clone().add(new THREE.Vector3(0, 1.3, 0)), p.clone().add(new THREE.Vector3(0, 0.5, 0))];
  }

  /** polite wave: the authored `wave` clip if present, else procedural */
  wave(seconds = 3) {
    const clip = this.clips.get('wave');
    if (clip && this.mixer) {
      const idle = this.clips.get('idle_breathe');
      clip.reset().setEffectiveWeight(1).fadeIn(0.4).play();
      idle?.fadeOut(0.4);
      const back = () => {
        idle?.reset().fadeIn(0.6).play();
        clip.fadeOut(0.6);
        this.mixer?.removeEventListener('finished', back);
      };
      this.mixer.addEventListener('finished', back);
      return;
    }
    this.gesture = { kind: 'wave', t: 0, dur: seconds };
  }

  nod(seconds = 1.6) {
    this.gesture = { kind: 'nod', t: 0, dur: seconds };
  }

  /** smile morph if the model has one (smile / smile_teeth); no-op otherwise */
  setSmile(amount: number, teeth = false) {
    this.setMorph(teeth ? 'smile_teeth' : 'smile', amount, 0.9);
    this.setMorph(teeth ? 'smile' : 'smile_teeth', 0, 0.9);
  }

  /** any morph target by name, eased (no-op if the model lacks it) */
  setMorph(name: string, target: number, speed = 1) {
    const m = this.morph.get(name) ?? { v: 0, target: 0, speed };
    m.target = target;
    m.speed = speed;
    this.morph.set(name, m);
  }

  /** stiff walk – only for scripted exits */
  walkTo(to: THREE.Vector3, speed = 0.9): Promise<void> {
    return new Promise((resolve) => {
      const from = this.root.position.clone();
      const dur = Math.max(0.1, from.distanceTo(to) / speed);
      this.walk = { from, to: to.clone(), t: 0, dur, resolve };
      const dir = to.clone().sub(from);
      this.root.rotation.y = Math.atan2(dir.x, dir.z);
    });
  }

  private applyDelta(bone: THREE.Bone, delta: THREE.Quaternion) {
    const parent = bone.parent!;
    parent.updateWorldMatrix(true, false);
    const parentQ = parent.getWorldQuaternion(this._q);
    const restWorld = parentQ.clone().multiply(this.rest.get(bone)!);
    const world = delta.clone().multiply(restWorld);
    bone.quaternion.copy(parentQ.invert().multiply(world));
    bone.updateMatrixWorld(true);
  }

  private bodyAxis(x: number, y: number, z: number) {
    return new THREE.Vector3(x, y, z).applyQuaternion(this.root.quaternion).normalize();
  }

  private updateGesture(dt: number) {
    const g = this.gesture;
    if (!g || !this.bones.arm) return;
    g.t += dt;
    const k = Math.min(1, g.t / g.dur);
    const env = Math.sqrt(Math.sin(Math.PI * k));
    const F = this.bodyAxis(0, 0, 1);
    const L = this.bodyAxis(1, 0, 0);
    if (g.kind === 'wave') {
      const arm = new THREE.Quaternion().setFromAxisAngle(F, -1.45 * env).premultiply(new THREE.Quaternion().setFromAxisAngle(L, -0.35 * env));
      this.applyDelta(this.bones.arm, arm);
      if (this.bones.fore) this.applyDelta(this.bones.fore, new THREE.Quaternion().setFromAxisAngle(F, (-1.25 + Math.sin(g.t * 7) * 0.28) * env));
    } else if (g.kind === 'nod' && this.bones.head) {
      this.applyDelta(this.bones.head, new THREE.Quaternion().setFromAxisAngle(L, Math.sin(k * Math.PI) * 0.32));
    }
    if (k >= 1) this.gesture = null;
  }

  /** head follows the camera, the body never does. Wrongness → over-rotation + slow tilt under a long gaze */
  private stare(dt: number) {
    const head = this.bones.head!;
    if (this.gesture?.kind === 'nod') return;
    this.headWeight = Math.min(1, this.headWeight + dt * 0.35);
    head.updateWorldMatrix(true, false);
    const hp = head.getWorldPosition(new THREE.Vector3());
    const dir = this.lookTarget!.clone().sub(hp).normalize();
    const fwd = this.bodyAxis(0, 0, 1);
    const ang = fwd.angleTo(dir);
    const wrongOn = this.wrongness > 0 && this.faceGaze > 2;
    this.overRot += ((wrongOn ? this.wrongness : 0) - this.overRot) * Math.min(1, dt * 0.25);
    this.tilt += ((wrongOn ? this.wrongness * 0.55 : 0) - this.tilt) * Math.min(1, dt * 0.18);
    const maxA = 1.3 + this.overRot * 1.2;
    if (ang > maxA) dir.lerpVectors(fwd, dir, maxA / ang).normalize();
    const delta = new THREE.Quaternion().setFromUnitVectors(fwd, dir);
    if (this.overRot > 0.01) {
      const side = Math.sign(new THREE.Vector3().crossVectors(fwd, dir).y) || 1;
      delta.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), side * this.overRot * 0.6));
    }
    if (this.tilt > 0.01) delta.multiply(new THREE.Quaternion().setFromAxisAngle(fwd, this.tilt));
    const w = this.headWeight * this.headWeight * (3 - 2 * this.headWeight);
    delta.slerp(new THREE.Quaternion(), 1 - w);
    this.applyDelta(head, delta);
  }

  private updateMorphs(dt: number) {
    if (!this.morphMeshes.length) return;
    // wrongness: under a long gaze his eyes widen, very slowly
    if (this.wrongness > 0.5) this.setMorph('eyes_wide', this.faceGaze > 2.5 ? this.wrongness : 0, 0.3);
    for (const [name, m] of this.morph) {
      m.v += (m.target - m.v) * Math.min(1, dt * m.speed);
      for (const mesh of this.morphMeshes) {
        const i = mesh.morphTargetDictionary![name];
        if (i !== undefined) mesh.morphTargetInfluences![i] = m.v;
      }
    }
  }

  update(dt: number) {
    if (!this.root.visible) return;
    // base pose: authored idle clip if present, otherwise bind pose; procedural deltas go on top
    if (this.mixer) {
      for (const [b, q] of this.bind) b.quaternion.copy(q); // bones the clip doesn't animate
      this.mixer.update(dt);
      for (const b of this.rest.keys()) this.rest.get(b)!.copy(b.quaternion);
    } else if (this.rigged) for (const [b, q] of this.rest) b.quaternion.copy(q);
    if (this.walk) {
      const w = this.walk;
      w.t += dt;
      const k = Math.min(1, w.t / w.dur);
      this.root.position.lerpVectors(w.from, w.to, k);
      this.root.position.y += Math.abs(Math.sin(w.t * 5.5)) * 0.02;
      if (k >= 1) {
        this.walk = null;
        w.resolve();
      }
    }
    this.root.updateMatrixWorld(true);
    if (this.rigged) {
      this.updateGesture(dt);
      if (this.lookTarget && !this.walk) this.stare(dt);
    }
    this.updateMorphs(dt);
  }
}
