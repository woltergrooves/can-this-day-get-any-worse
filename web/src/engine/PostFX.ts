import * as THREE from 'three/webgpu';
import {
  pass,
  mrt,
  output,
  normalView,
  packNormalToRGB,
  unpackRGBToNormal,
  renderOutput,
  uniform,
  vec2,
  vec3,
  vec4,
  float,
  mix,
  screenUV,
  smoothstep,
  length,
  time,
  fract,
  dot,
  Fn,
  hash,
  screenCoordinate,
  sample,
  screenSize,
  tan,
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { chromaticAberration } from 'three/addons/tsl/display/ChromaticAberrationNode.js';
import type { Settings } from './Quality';
import { TIERS } from './Quality';

/**
 * TSL post-processing chain:
 *   scene (MRT colour + normals) → GTAO → bloom → chromatic aberration
 *   → tone mapping (AgX/ACES, exposure) + sRGB → FXAA → vignette → film grain
 * Every stage is optional; call `build()` after changing settings.
 */
export class PostFX {
  readonly pipeline: THREE.RenderPipeline;
  readonly uniforms = {
    aoStrength: uniform(0.85),
    bloomStrength: uniform(0.28),
    chromatic: uniform(0.25),
    grain: uniform(0.065),
    vignette: uniform(0.55),
    /** 0..1 – game code can push this up for scares (adds CA, grain, vignette) */
    stress: uniform(0),
    /** 0..1 door-peephole lens: equidistant fisheye remap + circular mask */
    fisheye: uniform(0),
    /** half vertical FOV (radians) of the camera while the fisheye is active */
    fisheyeCamHalfFov: uniform(THREE.MathUtils.degToRad(70)),
    /** half FOV shown at the edge of the lens circle */
    fisheyeLensHalfFov: uniform(THREE.MathUtils.degToRad(64)),
    /** 0 = black, 1 = normal; screen fades */
    fade: uniform(1),
  };

  private nodes: { dispose(): void }[] = [];

  constructor(
    private renderer: THREE.WebGPURenderer,
    private scene: THREE.Scene,
    private camera: THREE.Camera,
  ) {
    this.pipeline = new THREE.RenderPipeline(renderer);
  }

  build(s: Settings): void {
    for (const n of this.nodes) n.dispose();
    this.nodes = [];

    const profile = TIERS[s.tier];
    const r = this.renderer;
    r.toneMapping = s.toneMapping === 'aces' ? THREE.ACESFilmicToneMapping : THREE.AgXToneMapping;
    r.toneMappingExposure = s.exposure;

    const scenePass = pass(this.scene, this.camera);
    this.nodes.push(scenePass);

    const u0 = this.uniforms;
    // Peephole lens: output radius ∝ angle (equidistant fisheye), source is rectilinear (∝ tan angle)
    const lensUV = Fn(() => {
      const aspect = screenSize.x.div(screenSize.y);
      const p = screenUV.sub(0.5).mul(vec2(aspect, 1)).toVar();
      const r = length(p).max(1e-5);
      const theta = r.div(0.5).mul(u0.fisheyeLensHalfFov);
      const rSrc = tan(theta.min(1.5)).div(tan(u0.fisheyeCamHalfFov)).mul(0.5);
      const src = p.div(r).mul(rSrc).div(vec2(aspect, 1)).add(0.5);
      return mix(screenUV, src, u0.fisheye);
    })();
    const sceneTex = scenePass.getTextureNode('output');
    let color: any = sceneTex.sample(lensUV);

    if (s.ao) {
      scenePass.setMRT(mrt({ output, normal: packNormalToRGB(normalView) }));
      const normalTex = scenePass.getTexture('normal');
      normalTex.type = THREE.UnsignedByteType;
      const normalTexNode = scenePass.getTextureNode('normal');
      const normalNode = sample((uvNode: any) => unpackRGBToNormal(normalTexNode.sample(uvNode)));
      const aoPass = ao(scenePass.getTextureNode('depth'), normalNode as any, this.camera);
      aoPass.resolutionScale = profile.aoResolution;
      aoPass.samples.value = profile.aoSamples;
      aoPass.radius.value = 0.45;
      aoPass.distanceExponent.value = 1.4;
      aoPass.thickness.value = 1.2;
      this.nodes.push(aoPass as any);
      const aoValue = aoPass.getTextureNode().sample(lensUV).r;
      // Multiply onto the final lit colour: in a scene lit almost only by the
      // flashlight, AO on indirect light alone would be invisible.
      color = vec4(color.rgb.mul(mix(float(1), aoValue, this.uniforms.aoStrength)), color.a);
    }

    if (s.bloom) {
      const b = bloom(color, 1, 0.55, 0.6);
      b.strength = this.uniforms.bloomStrength as any;
      this.nodes.push(b as any);
      color = color.add(b);
    }

    if (s.chromatic) {
      // kept low: strong CA turns high-frequency textures (curtains, tiles) into rainbow stripes
      const strength = this.uniforms.chromatic.mul(0.6).add(this.uniforms.stress.mul(0.45));
      const ca = chromaticAberration(color, strength as any, vec2(0.5, 0.5) as any, 1.06 as any);
      this.nodes.push(ca as any);
      color = ca;
    }

    let out: any = renderOutput(color);

    if (s.fxaa) {
      const f = fxaa(out);
      this.nodes.push(f as any);
      out = f;
    }

    const vignetteOn = s.vignette ? 1 : 0;
    const grainOn = s.grain ? 1 : 0;
    const u = this.uniforms;

    const finalNode = Fn(() => {
      const c = out.rgb.toVar();
      // vignette (display-referred, slightly oval)
      const d = length(screenUV.sub(0.5).mul(vec2(1.0, 0.85))).toVar();
      const vig = smoothstep(float(0.85), float(0.2), d.mul(float(1).add(u.stress.mul(0.6))));
      c.assign(c.mul(mix(float(1), vig, u.vignette.mul(vignetteOn))));
      // film grain: per-pixel temporal hash, stronger in shadows
      const seed = screenCoordinate.xy.add(fract(time.mul(13.37)).mul(1000));
      const n = hash(seed.x.add(seed.y.mul(4096.0))).sub(0.5);
      const lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
      const amt = u.grain.add(u.stress.mul(0.08)).mul(float(1).sub(lum.mul(0.7))).mul(grainOn);
      c.assign(c.add(n.mul(amt)));
      // peephole: circular lens mask with a dirty dark rim
      const aspect = screenSize.x.div(screenSize.y);
      const pr = length(screenUV.sub(0.5).mul(vec2(aspect, 1)));
      const lens = smoothstep(float(0.5), float(0.44), pr).mul(smoothstep(float(0.5), float(0.25), pr).mul(0.35).add(0.65));
      c.assign(c.mul(mix(float(1), lens, u.fisheye)));
      c.assign(c.mul(u.fade));
      return vec4(c.max(0), 1);
    })();

    this.pipeline.outputColorTransform = false;
    this.pipeline.outputNode = finalNode;
    this.pipeline.needsUpdate = true;
  }

  render(): void {
    this.pipeline.render();
  }
}
