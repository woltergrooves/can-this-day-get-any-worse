import * as THREE from 'three/webgpu';
import { MeshBVH } from 'three-mesh-bvh';

const _box = new THREE.Box3();
const _seg = new THREE.Line3();
const _triP = new THREE.Vector3();
const _capP = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _ray = new THREE.Ray();

/**
 * Static collision world: all collision meshes are merged (in world space)
 * into one geometry with a BVH. Supports capsule push-out and raycasts.
 */
export class CollisionWorld {
  bvh: MeshBVH | null = null;
  geometry: THREE.BufferGeometry | null = null;

  build(meshes: THREE.Mesh[]): void {
    const positions: number[] = [];
    const v = new THREE.Vector3();
    for (const mesh of meshes) {
      mesh.updateWorldMatrix(true, false);
      const g = mesh.geometry;
      const pos = g.getAttribute('position');
      if (!pos) continue;
      const index = g.getIndex();
      const count = index ? index.count : pos.count;
      for (let i = 0; i < count; i++) {
        const vi = index ? index.getX(i) : i;
        v.fromBufferAttribute(pos as THREE.BufferAttribute, vi).applyMatrix4(mesh.matrixWorld);
        positions.push(v.x, v.y, v.z);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    this.geometry?.dispose();
    this.geometry = geo;
    this.bvh = new MeshBVH(geo as any, { maxLeafSize: 8 } as any);
  }

  /**
   * Pushes a capsule (segment start=bottom sphere centre, end=top sphere
   * centre) out of all geometry. Mutates `segment` in place.
   */
  resolveCapsule(segment: THREE.Line3, radius: number, iterations = 2): void {
    if (!this.bvh) return;
    for (let it = 0; it < iterations; it++) {
      _seg.copy(segment);
      _box.makeEmpty();
      _box.expandByPoint(_seg.start);
      _box.expandByPoint(_seg.end);
      _box.min.addScalar(-radius);
      _box.max.addScalar(radius);
      this.bvh.shapecast({
        intersectsBounds: (box: THREE.Box3) => box.intersectsBox(_box),
        intersectsTriangle: (tri: any) => {
          const distance = tri.closestPointToSegment(_seg, _triP, _capP);
          if (distance < radius) {
            const depth = radius - distance;
            _dir.subVectors(_capP, _triP);
            if (_dir.lengthSq() < 1e-12) _dir.copy(tri.getNormal(new THREE.Vector3()));
            _dir.normalize();
            _seg.start.addScaledVector(_dir, depth);
            _seg.end.addScaledVector(_dir, depth);
          }
          return false;
        },
      } as any);
      segment.copy(_seg);
    }
  }

  /** distance to first hit or Infinity */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, far = 100): number {
    if (!this.bvh) return Infinity;
    _ray.origin.copy(origin);
    _ray.direction.copy(dir);
    const hit = this.bvh.raycastFirst(_ray as any, THREE.DoubleSide as any, 0, far);
    return hit ? hit.distance : Infinity;
  }
}
