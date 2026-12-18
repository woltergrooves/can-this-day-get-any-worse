import * as THREE from 'three/webgpu';

/**
 * Builds a dim procedural "room" (dirty walls, a cold window slit, a warm
 * doorway glow) and prefilters it with PMREM. Used as scene.environment so
 * PBR materials get subtle, believable reflections without any HDR file.
 */
export function buildEnvironment(renderer: THREE.WebGPURenderer): THREE.Texture {
  const env = new THREE.Scene();
  const room = new THREE.Mesh(
    new THREE.BoxGeometry(12, 4, 20),
    new THREE.MeshBasicMaterial({ color: 0x2a2c2b, side: THREE.BackSide }),
  );
  room.position.y = 1.5;
  env.add(room);

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 20), new THREE.MeshBasicMaterial({ color: 0x141414 }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.49;
  env.add(floor);

  const panel = (w: number, h: number, color: number, intensity: number, pos: THREE.Vector3Tuple, rotY = 0, rotX = 0) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(intensity), side: THREE.DoubleSide }),
    );
    m.position.set(...pos);
    m.rotation.set(rotX, rotY, 0);
    env.add(m);
  };
  // fluorescent strips on the ceiling (cool)
  for (let z = -8; z <= 8; z += 4) panel(0.3, 1.6, 0xcfe6ff, 2.2, [0, 3.45, z], 0, Math.PI / 2);
  // warm doorway glow at one end
  panel(2.0, 2.6, 0xffb070, 1.4, [0, 0.8, -9.9]);
  // cold window slit on a side wall
  panel(4.0, 0.5, 0x7090b0, 1.0, [5.95, 2.4, 2], -Math.PI / 2);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const rt = pmrem.fromScene(env, 0.035);
  pmrem.dispose();
  env.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
  });
  return rt.texture;
}
